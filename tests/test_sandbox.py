"""Deterministic supervisor protocol and deadline checks, no Docker or clock sleeps."""

import json
import queue
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, patch

from evaluator import judge, sandbox


class PoolTickets(unittest.TestCase):
    def test_single_use_and_drain_only_created_matching_containers(self):
        with tempfile.TemporaryDirectory() as directory:
            pool = sandbox.SandboxPool(directory + '/pool.sqlite', 1)
            pool.env['DOCKER_HOST'] = 'unix:///test'
            args = ['--network=none', 'image']
            self.assertIsNone(pool.claim(args))
            spec, _ = pool.next_spec
            cid = 'e' * 64
            created = f'created /forge-warm-{"a" * 32} {spec}'.encode()
            output = [cid.encode(), created, cid.encode(), b'running', cid.encode(), created, b'']
            pool._invoke = MagicMock(side_effect=lambda cmd: subprocess.CompletedProcess(cmd, 0, output.pop(0)))
            pool._replenish(spec, args)
            pool._replenish(spec, args)
            self.assertEqual(pool._invoke.call_count, 1)
            self.assertIsNone(pool.claim(['another image']))
            self.assertEqual(pool.claim(args), cid)
            self.assertIsNone(pool.claim(args))
            pool._replenish(spec, args)
            pool.drain()
            self.assertEqual(pool._invoke.call_args.args[0][0], 'inspect')
            pool._replenish(spec, args)
            pool.drain()
            pool._invoke.assert_called_with(['rm', cid])
            self.assertFalse(output)


class SandboxDeadlines(unittest.TestCase):
    def setUp(self):
        self.proc = self.enterContext(patch.object(sandbox.subprocess, "Popen")).return_value
        self.enterContext(patch.object(sandbox.threading, "Thread"))
        self.clock = 0.0
        self.enterContext(patch.object(sandbox.time, "monotonic", side_effect=lambda: self.clock))
        self.get = self.enterContext(patch.object(sandbox.queue, "Queue")).return_value.get
        self.trace = []
        self.addCleanup(sandbox.timings.reset, sandbox.timings.set(self.trace))

    def open(self, mode="run"):
        return sandbox.Sandbox("fixture", dict(mode=mode, input="private"), 256, 3)

    def test_no_payload_before_valid_handshake(self):
        for frame in (b'{"status":"ok"}\n', b"ready", b"", b"ready!\n"):
            self.proc.wait.return_value = 137
            self.get.return_value = frame
            with self.assertRaises(sandbox.Failure) as failure:
                self.open()
            self.assertEqual(failure.exception.status, "infra")
            self.proc.stdin.write.assert_not_called()
            self.assertFalse(self.trace[-1]["ready"])
        self.assertEqual(self.proc.stdout.close.call_count, 4)

    def test_late_ready_rejected_even_if_queued(self):
        def late(timeout):
            self.clock += timeout
            if self.clock < 8:
                raise queue.Empty
            return b"ready\n"

        self.get.side_effect = late
        with self.assertRaisesRegex(sandbox.Failure, "startup deadline") as failure:
            self.open("build")
        self.assertEqual(failure.exception.status, "infra")
        self.assertEqual(self.trace[0]["startupMs"], 8000)
        self.assertTrue(self.trace[0]["startupExpired"])
        self.assertNotIn("killMs", self.trace[0])
        self.proc.stdin.write.assert_not_called()
        self.proc.wait.assert_called_once_with(timeout=0.25)

    def test_stalled_startup_reaps_the_exact_container_before_reporting(self):
        def stall(timeout):
            self.clock += timeout
            raise queue.Empty

        self.get.side_effect = stall
        self.proc.wait.side_effect = [subprocess.TimeoutExpired("docker", 0.25), 137]
        with patch.object(sandbox.subprocess, "run") as kill:
            kill.return_value.returncode = 0
            with self.assertRaisesRegex(sandbox.Failure, "startup deadline") as failure:
                self.open()
        self.assertEqual(failure.exception.status, "infra")
        self.assertEqual([c.kwargs["timeout"] for c in self.proc.wait.call_args_list], [0.25, 10])
        name = sandbox.subprocess.Popen.call_args.args[0][3]
        self.assertEqual(kill.call_args.args[0], ["docker", "kill", name])
        self.proc.stdin.write.assert_not_called()
        self.proc.stdout.close.assert_called_once()

    def test_lease_loss_during_startup_prevents_send(self):
        lost = threading.Event()
        self.addCleanup(sandbox.cancelled.reset, sandbox.cancelled.set(lost))

        def lose(timeout):
            self.clock = 8.01  # Lease loss wins even if the deadline also elapsed.
            lost.set()
            return b"ready\n"

        self.get.side_effect = lose
        with self.assertRaisesRegex(sandbox.Failure, "lease lost"):
            self.open()
        self.proc.stdin.write.assert_not_called()
        self.assertFalse(self.trace[0]["ready"] or self.trace[0]["startupExpired"])
        self.proc.wait.assert_called_once_with(timeout=0.25)

    def test_early_eof_does_not_wait_twice_for_a_stuck_launcher(self):
        self.get.return_value = b""
        self.proc.poll.return_value = None
        self.proc.wait.side_effect = [subprocess.TimeoutExpired("docker", 0.25), 137]
        with patch.object(sandbox.subprocess, "run") as kill:
            kill.return_value.returncode = 0
            with self.assertRaisesRegex(sandbox.Failure, "closed before ready") as failure:
                self.open()
        self.assertEqual(failure.exception.status, "infra")
        self.assertEqual([c.kwargs["timeout"] for c in self.proc.wait.call_args_list], [0.25, 10])
        kill.assert_called_once()
        self.proc.stdin.write.assert_not_called()

    def test_exit_137_requires_ready_before_charging_memory(self):
        self.proc.poll.return_value = self.proc.wait.return_value = 137
        self.get.side_effect = [b"", b"ready\n", b""]
        with self.assertRaisesRegex(sandbox.Failure, "sandbox exit 137") as early:
            self.open()
        self.assertEqual(early.exception.status, "infra")
        with self.open() as box:
            with self.assertRaisesRegex(sandbox.Failure, "sandbox exit 137") as late:
                box.receive()
        self.assertEqual(late.exception.status, "memory")

    def test_cleanup_racing_container_creation_retries_only_the_same_name(self):
        self.get.return_value = b""
        self.proc.poll.return_value = None
        self.proc.wait.side_effect = [
            subprocess.TimeoutExpired("docker", 0.25),
            subprocess.TimeoutExpired("docker", 2),
            137,
        ]
        with patch.object(sandbox.subprocess, "run") as kill:
            kill.side_effect = [
                subprocess.CompletedProcess([], 1, stderr=b"No such container: fixture"),
                subprocess.CompletedProcess([], 0),
            ]
            with self.assertRaisesRegex(sandbox.Failure, "closed before ready"):
                self.open()
        name = sandbox.subprocess.Popen.call_args.args[0][3]
        self.assertEqual([c.args[0] for c in kill.call_args_list], [["docker", "kill", name]] * 2)
        self.assertEqual([c.kwargs["timeout"] for c in self.proc.wait.call_args_list], [0.25, 2, 8])
        self.assertEqual(self.trace[0]["killAttempts"], 2)
        self.proc.stdout.close.assert_called_once()

    def test_cleanup_does_not_retry_or_hide_a_daemon_error(self):
        self.get.return_value = b""
        self.proc.poll.return_value = None
        self.proc.wait.side_effect = [subprocess.TimeoutExpired("docker", 0.25), 1]
        with patch.object(sandbox.subprocess, "run") as kill:
            kill.return_value = subprocess.CompletedProcess([], 1, stderr=b"permission denied")
            with self.assertRaisesRegex(sandbox.Failure, "container cleanup failed"):
                self.open()
        kill.assert_called_once()
        self.proc.stdout.close.assert_called_once()

    def test_missing_response_is_not_guest_timeout_and_handshake_does_not_extend_cap(self):
        for mode, expected in [("run", "infra"), ("talk", "infra"), ("build", "timeout")]:
            self.clock = 0

            def ready(timeout):
                self.clock += timeout
                if self.clock < 7:
                    raise queue.Empty
                return b"ready\n"

            self.get.side_effect = ready
            with self.open(mode) as box:
                self.clock = 11
                with self.assertRaisesRegex(sandbox.Failure, "deadline") as failure:
                    box.receive()
                self.assertEqual(failure.exception.status, expected)
            self.assertEqual(
                self.trace[-1],
                dict(mode=mode, ready=True, startupMs=7000, requestMs=4000, cleanupMs=0),
            )
        self.assertNotIn("private", json.dumps(self.trace))

    def test_guest_timeout_is_terminal_and_interactive_frames_are_preserved(self):
        self.get.side_effect = [b"ready\n", b'{"line":"ready"}\n', b'{"status":"timeout"}\n']
        with self.open("talk") as box:
            self.assertEqual(box.receive(), {"line": "ready"})
            with self.assertRaises(sandbox.Failure) as failure:
                box.receive()
            self.assertEqual(failure.exception.status, "timeout")
        self.proc.wait.assert_called_once_with(timeout=5)

    def test_referee_timeout_not_charged_to_player(self):
        ref = MagicMock()
        ref.__enter__.return_value.receive.side_effect = sandbox.Failure("timeout")
        with patch.object(judge, "Sandbox", return_value=ref):
            with self.assertRaisesRegex(sandbox.Failure, "referee") as failure:
                judge.dialogue("fixture", {"timeMs": 1000}, {}, "", 256, 1)
            self.assertEqual(failure.exception.status, "infra")
