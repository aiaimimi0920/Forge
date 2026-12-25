"""Offline checks for the cross-host stdio boundary. No SSH, Docker or Worker."""

import io
import os
import shlex
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from tests import crosshost as x

IMAGE = "sha256:" + "1" * 64
FRAME = dict(step=1, state="42", ms=15.5, memory=100, cpu=15)
SAVED = dict(job="fixture", index=0, token="a" * 64, **FRAME)
TASK = dict(
    job=SAVED["job"],
    index=0,
    token="b" * 64,
    stage="official",
    resume=FRAME,
    sourceHash="c" * 64,
    source=dict(language="python", files={"main.py": x.SOURCE}, params={}),
    problem=dict(type="standard", steps=2, profile="standard", memoryMB=256, timeMs=3000),
    test=dict(input="41", expected="42"),
    non_required="private-metadata",
)
HANDLE = dict(job=SAVED["job"], index=0, token="stdio:1")
REPORT = dict(
    status="ok", score=1, ms=32, p95=32, p99=32, cpu=30, memory=101, metrics={"jitter": 0}
)


def frames(*items):
    return io.BytesIO(b"".join(x.encode(item, 8192) for item in items))


class StdioBoundary(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, FORGE_DEPENDENCIES="{}", FORGE_KEY="dummy-key"))
        self.hello = x.inventory({"standard": IMAGE})
        self.api = Mock(return_value=TASK)
        self.prove = Mock()
        self.checked = x.successor(self.api, IMAGE, SAVED, self.prove)

    def test_ssh_stream_replayed_by_work_without_credentials_or_ports(self):
        self.api.side_effect = [TASK, {"state": "done"}]
        messages = [
            [1, "claim", self.hello],
            [2, "result", dict(**HANDLE, report=REPORT)],
            [2, "closed"],
        ]
        proc = MagicMock()
        proc.stdin = io.BytesIO()
        proc.stdout = frames(["ready", "peer", "engine-2", IMAGE], *messages)
        proc.wait.return_value = proc.poll.return_value = 0
        args = SimpleNamespace(ssh="alias", expect_hostname="peer", remote_image=IMAGE)
        with (
            patch.object(x.subprocess, "check_output", return_value="engine-1"),
            patch.object(x.socket, "gethostname", return_value="local"),
            patch.object(x.subprocess, "Popen") as launch,
        ):
            launch.return_value.__enter__.return_value = proc
            x.ssh_takeover(args, self.checked)
        cmd = launch.call_args.args[0]
        self.assertIn("-oClearAllForwardings=yes", cmd)
        self.assertFalse(set(cmd) & {"-L", "-R", "-D"})
        self.assertNotIn("FORGE_KEY", launch.call_args.kwargs["env"])
        compile(shlex.split(cmd[-1])[-1], "<peer>", "exec")
        for value in ("dummy-key", SAVED["token"], TASK["token"], TASK["non_required"]):
            self.assertNotIn(value.encode(), proc.stdin.getvalue())
        self.api.assert_called_with(
            "result", dict(job="fixture", index=0, token=TASK["token"], report=REPORT)
        )
        self.prove.assert_called_once_with(REPORT)
        proc.stdin.seek(0)
        self.assertEqual(x.receive(proc.stdin), ["peer", IMAGE])
        x.receive(proc.stdin, 131072)  # Runner archive; only the two RPC responses remain.
        replay = io.BytesIO()
        with patch("runner.__main__.evaluate", return_value=REPORT) as judge:
            x.peer_rpc(x.work, IMAGE, proc.stdin, replay)
        self.assertEqual(judge.call_args.args[6], FRAME)
        self.assertEqual(replay.getvalue(), frames(*messages).getvalue())

    def test_only_issued_lease_can_send_heartbeats_or_results(self):
        for op, data in (
            ("result", HANDLE),
            ("cancel", {}),
            ("claim", dict(self.hello, segmented=1)),
        ):
            with self.assertRaises(ValueError):
                self.checked(op, data)
        self.api.assert_not_called()
        self.checked("claim", self.hello)
        self.checked("heartbeat", HANDLE)
        self.api.assert_called_with("heartbeat", dict(job="fixture", index=0, token=TASK["token"]))
        for op, data in (
            ("claim", self.hello),
            ("checkpoint", HANDLE),
            ("revoke", HANDLE),
            ("heartbeat", dict(HANDLE, job="other")),
            ("heartbeat", dict(HANDLE, index=False)),
            ("heartbeat", dict(HANDLE, token=TASK["token"])),
            ("heartbeat", dict(HANDLE, x=1)),
            ("result", dict(HANDLE, report=dict(REPORT, score=True))),
            ("result", dict(HANDLE, report=dict(REPORT, ms=1))),
            ("result", dict(HANDLE, report=dict(REPORT, diagnostic="unexpected"))),
        ):
            with self.assertRaises(ValueError):
                self.checked(op, data)
        self.assertEqual(self.api.call_count, 2)
        self.prove.assert_not_called()

    def test_foreign_or_unresumed_task_is_not_forwarded(self):
        for change in (
            dict(job="other"),
            dict(index=1),
            dict(token=SAVED["token"]),
            dict(resume={}),
        ):
            self.api.return_value = dict(TASK, **change)
            with self.assertRaises(ValueError):
                self.checked("claim", self.hello)

    def test_bounded_messages_and_strict_acknowledgements(self):
        for raw in (b"0", b"0" * 8192 + b"\n", b'{"a":1,"a":2}\n', b"NaN\n", b"\xff\n"):
            with self.assertRaises(OSError):
                x.receive(io.BytesIO(raw))
        for seq, op in ((True, "claim"), (2, "claim"), (1, "access")):
            with self.assertRaises(ValueError):
                x.serve(frames([seq, op, {}]), io.BytesIO(), self.checked)
        self.api.assert_not_called()
        with self.assertRaises(OSError):
            x.peer_rpc(x.work, IMAGE, frames([2, "ack", None]), io.BytesIO())
        with self.assertRaises(OSError):
            x.serve(frames([1, "result", {}]), io.BytesIO(), Mock(return_value={"state": "done"}))

    def test_block_nonlocal_daemons_before_probing(self):
        local = "unix:///fixture.sock"
        with patch.object(Path, "is_socket", return_value=True), patch.object(x, "probe") as probe:
            for env, endpoint in (("", "ssh://host"), ("tcp://host", local), (local, "tcp://host")):
                probe.return_value = endpoint
                with patch.dict(os.environ, DOCKER_HOST=env), self.assertRaises(RuntimeError):
                    x.check_socket()
            probe.return_value = local
            with patch.dict(os.environ, DOCKER_HOST=local):
                x.check_socket()
            self.assertTrue(all(c.args[:2] == ("context", "inspect") for c in probe.call_args_list))
