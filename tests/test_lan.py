import io
import os
import shlex
import ssl
import threading
import unittest
from contextlib import redirect_stdout
from http.client import IncompleteRead
from unittest.mock import MagicMock, call, patch
from urllib.error import HTTPError, URLError

from runner.__main__ import LanHTTPS, LanSession, work
from runner.lan import Engine, ServiceFailure, invoke, read_key, serve
from runner.sandbox import cancelled, docker_env, timings

IMAGE = "sha256:" + "a" * 64


def connection(status=200):
    conn = MagicMock()
    response = conn.getresponse.return_value.__enter__.return_value
    response.status = status
    response.will_close = False
    response.read.return_value = b"null"
    return conn


@patch.dict(os.environ, FORGE_KEY="fixture", FORGE_URL="https://example.invalid")
@patch("runner.__main__.select.select", return_value=([], [], []))
@patch("runner.__main__.HTTPSConnection")
class SessionTests(unittest.TestCase):
    def setUp(self):
        self.session = LanSession()
        self.addCleanup(self.session.close)

    def send(self, op):
        return invoke(op, {}, session=self.session)

    def test_reuse_and_timeout_reset(self, factory, ready):
        conn = factory.return_value = connection()
        for op in ("claim", "heartbeat", "result"):
            self.assertIsNone(self.send(op))
        self.session.close()
        factory.assert_called_once()
        conn.close.assert_called_once()
        self.assertEqual(conn.sock.settimeout.call_args_list, [call(25), call(12), call(25)])
        self.assertEqual(
            [c.args[1] for c in conn.request.call_args_list],
            ["/api/claim", "/api/heartbeat", "/api/result"],
        )
        for c in conn.request.call_args_list:
            self.assertEqual(c.kwargs["headers"]["Authorization"], "Bearer fixture")

    def test_discard_stale_changed_and_closing_connections(self, factory, ready):
        sockets = [connection() for _ in range(5)]
        factory.side_effect = sockets
        with patch("runner.__main__.time.monotonic", return_value=1) as clock:
            self.send("claim")
            clock.return_value += 25
            self.send("claim")
            os.environ["FORGE_URL"] = "https://other.invalid"
            self.send("claim")
            ready.return_value = ([sockets[2].sock], [], [])
            sockets[3].getresponse.return_value.__enter__.return_value.will_close = True
            self.send("claim")
            self.send("claim")
        self.session.close()
        for conn in sockets:
            conn.close.assert_called_once()
            conn.request.assert_called_once()

    def test_overlapping_checkpoint_and_heartbeat(self, factory, ready):
        checkpoint, heartbeat = connection(), connection()
        factory.side_effect = [checkpoint, heartbeat]
        checkpoint.request.side_effect = lambda *a, **k: self.send("heartbeat")
        self.send("checkpoint")
        self.send("result")
        checkpoint.close.assert_called_once()
        self.assertEqual(
            [c.args[1] for c in heartbeat.request.call_args_list], ["/api/heartbeat", "/api/result"]
        )

    def test_startup_hint_is_bounded_fresh_and_only_sent_on_claim(self, factory, ready):
        conn = factory.return_value = connection()
        previous = timings.get()

        def run(engine, stopped, send, cache):
            def sample(ms, age=0, ok=True, expired=False):
                timings.get().append(
                    dict(
                        ready=ok, startupExpired=expired, startupMs=ms, requestMs=age, cleanupMs=10
                    )
                )

            def headers(op="claim"):
                send(op, {})
                return conn.request.call_args.kwargs["headers"]

            sample(700, 120000)
            sample(2000, ok=False)
            self.assertNotIn("X-forge-startup", headers())
            sample(600, 6000)
            sample(4010, 3000)
            sample(8123, 1000, ok=False, expired=True)
            sample(900, 5000)
            self.assertEqual(headers()["X-forge-startup"], "900:4010:8000")
            for op in ("heartbeat", "checkpoint", "result"):
                self.assertNotIn("X-forge-startup", headers(op))
            clock.return_value += 116
            self.assertEqual(headers()["X-forge-startup"], "4010:8000")
            clock.return_value += 4
            self.assertNotIn("X-forge-startup", headers())

        with patch("runner.lan._serve", run), patch("time.monotonic", return_value=500) as clock:
            serve(None, None)
        self.assertIs(timings.get(), previous)

    def test_pressure_only_sampled_on_local_claim_and_cleared(self, factory, ready):
        conn = factory.return_value = connection()
        sensor = MagicMock(side_effect=["io", None])

        def run(engine, stopped, send, cache):
            for op in ("claim", "heartbeat", "checkpoint", "result", "claim"):
                send(op, {})

        with (
            patch("runner.lan.linux_pressure", sensor),
            patch("runner.lan.sys.platform", "linux"),
            patch("runner.lan._serve", run),
        ):
            serve(Engine(IMAGE, native=True), None)
            serve(Engine(IMAGE, "peer", "fixture"), None)
        self.assertEqual(sensor.call_count, 2)
        headers = [c.kwargs["headers"].get("X-forge-pressure") for c in conn.request.call_args_list]
        self.assertEqual(headers, ["io"] + [None] * 9)

    def test_warm_labels_only_on_claim_and_only_while_resident(self, factory, ready):
        conn = factory.return_value = connection()
        job = "1327a070-97da-40fe-a9c0-ef4d8c3197df"

        def run(engine, stopped, send, cache):
            cache["one"] = cache["two"] = {}
            cache.remember("one", job)
            cache.remember("two", "invalid\nvalue")
            for op in ("claim", "heartbeat", "checkpoint", "result"):
                send(op, {})
            cache.pop("one")
            send("claim", {})

        with patch("runner.lan._serve", run):
            serve(None, None)
        headers = [c.kwargs["headers"].get("X-forge-warm") for c in conn.request.call_args_list]
        self.assertEqual(headers, [job] + [None] * 4)

    def test_failure_no_replay_and_recovery_window(self, factory, ready):
        failed, ok = connection(), connection()
        factory.side_effect = [failed, ok]
        with patch("runner.__main__.time.monotonic", return_value=1) as clock:
            self.send("claim")
            failed.getresponse.side_effect = IncompleteRead(b"private")
            with self.assertRaises(ServiceFailure):
                self.send("result")
            self.assertEqual(failed.request.call_count, 2)
            failed.close.assert_called_once()
            ok.request.assert_not_called()
            self.send("claim")
            self.assertEqual(ok.request.call_args.kwargs["headers"]["X-forge-link"], "recovering")
            self.send("heartbeat")
            self.assertNotIn("X-forge-link", ok.request.call_args.kwargs["headers"])
            clock.return_value += 300
            self.assertEqual(self.session.recovering_until, clock.return_value)
            last = connection()
            factory.side_effect = [last]
            self.send("claim")
            self.assertNotIn("X-forge-link", last.request.call_args.kwargs["headers"])

    def test_no_redirect_or_replay_and_only_transient_link_hint(self, factory, ready):
        for code in (302, 401, 409, 429, 503):
            conn = factory.return_value = connection(code)
            with self.assertRaises(ServiceFailure) as error:
                self.send("heartbeat")
            self.assertEqual(error.exception.code, code)
            self.assertEqual(bool(self.session.recovering_until), code == 503)
            conn.request.assert_called_once()
            conn.close.assert_called_once()


class LanTests(unittest.TestCase):
    def poll_sequence(self, outcomes, extra_cost=0):
        stopped = threading.Event()
        delays = []
        now = 100
        steps = iter(outcomes)

        def poll(*args):
            nonlocal now
            if len(delays) == 1:
                now += extra_cost
            outcome = next(steps)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        def wait(delay):
            nonlocal now
            delays.append(delay)
            now += delay
            if len(delays) == sum(x is not True for x in outcomes):
                stopped.set()

        with (
            patch("runner.lan.work", side_effect=poll) as work,
            patch("runner.lan.time.monotonic", side_effect=lambda: now),
            patch(
                "runner.lan.subprocess.check_output", return_value=(IMAGE + ":linux").encode()
            ) as probe,
            patch.object(stopped, "wait", side_effect=wait),
        ):
            self.assertEqual(serve(Engine(IMAGE), stopped), 0)
        self.assertEqual(work.call_count, len(outcomes))
        self.assertEqual(probe.call_count, len(outcomes))
        return delays

    def test_single_early_poll_then_original_schedule(self):
        self.assertEqual(self.poll_sequence([False] * 4), [9] * 4)
        self.assertEqual(
            self.poll_sequence([True, True] + [False] * 6, 0.25), [0.5, 1.25, 4, 8, 9, 9]
        )
        self.assertEqual(self.poll_sequence([True, False, True, False]), [0.5, 0.5])
        self.assertEqual(self.poll_sequence([True, False, False, False], 2), [0.5, 0, 4])

    def test_throttle_ends_early_poll_window(self):
        limited = HTTPError("https://example.invalid", 429, "", {}, None)
        self.assertEqual(self.poll_sequence([True, False, limited, False]), [0.5, 25, 9])
        self.assertEqual(self.poll_sequence([True, limited, False]), [25, 9])

    @patch("runner.__main__.HTTPSConnection")
    def test_lan_connect_failover_before_send(self, factory):
        slow, ready = MagicMock(), MagicMock()
        slow.connect.side_effect = TimeoutError()
        factory.side_effect = [slow, ready]
        self.assertIs(LanHTTPS.connect("example.invalid", timeout=12), ready)
        self.assertEqual(factory.call_count, 2)
        factory.assert_called_with("example.invalid", timeout=3)
        slow.close.assert_called_once()
        slow.request.assert_not_called()
        ready.connect.assert_called_once()
        ready.sock.settimeout.assert_called_once_with(12)
        self.assertEqual(ready.timeout, 12)

    @patch("runner.__main__.HTTPSConnection")
    def test_lan_connect_limits(self, factory):
        for error, elapsed, attempts in [
            (ssl.SSLCertVerificationError(), 0, 1),
            (TimeoutError(), 8, 1),
            (OSError(101, "private"), 1, 2),
        ]:
            factory.reset_mock()
            factory.return_value.connect.side_effect = error
            with patch("runner.__main__.time.monotonic", side_effect=[0, elapsed]):
                with self.assertRaises(type(error)):
                    LanHTTPS.connect("example.invalid", timeout=25)
            self.assertEqual(factory.call_count, attempts)
            self.assertEqual(factory.return_value.close.call_count, attempts)
        failure = ServiceFailure("claim", URLError(OSError(101, "private")))
        self.assertEqual(failure.reason, "OSError errno=101")

    @patch.dict(os.environ, FORGE_KEY="fixture", FORGE_URL="https://example.invalid")
    @patch("runner.__main__.HTTPSConnection")
    def test_lan_does_not_reconnect_after_send(self, factory):
        conn = factory.return_value
        conn.getresponse.side_effect = TimeoutError("private")
        with self.assertRaises(ServiceFailure):
            invoke("result", {"token": "private"})
        factory.assert_called_once_with("example.invalid", timeout=3)
        conn.request.assert_called_once()
        conn.sock.settimeout.assert_called_once_with(25)

    def test_native_socket_is_not_a_bridge(self):
        engine = Engine(IMAGE, native=True)
        self.assertEqual(
            engine.command(["docker", "kill", "box"])[:3],
            ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"],
        )
        with self.assertRaises(ValueError):
            Engine(IMAGE, "peer", "pc2", native=True)

    def test_windows_pipe_preamble(self):
        for prefix in (b"", b"\xef\xbb\xbf"):
            stream = io.BytesIO(prefix + b"a" * 64 + b"\r\n")
            self.assertEqual(read_key(stream), "a" * 64)
        with self.assertRaises(ValueError):
            read_key(io.BytesIO(b"a" * 65 + b"\n"))

    def test_target_validation(self):
        for args in [
            ("rust:latest",),
            (IMAGE, "-v", "pc2"),
            (IMAGE, "peer"),
            (IMAGE, "peer", "pc2; id"),
        ]:
            with self.assertRaises(ValueError):
                Engine(*args)
        engine = Engine(IMAGE)
        self.assertEqual(
            engine.command(["docker", "kill", "box"])[2],
            "npipe:////./pipe/dockerDesktopLinuxEngine",
        )
        with self.assertRaises(ValueError):
            engine.command(["docker", "run", "other", "-I", "-B", "-c", "guest"])

    def test_ssh_keeps_guest_as_one_argument(self):
        engine = Engine(IMAGE, "peer", "pc2")
        args = ["run", "--network=none", IMAGE, "-I", "-B", "-c", "print('quoted')\n# $HOME; exit"]
        cmd = engine.command(["docker", *args])
        self.assertIn("-oStrictHostKeyChecking=yes", cmd)
        self.assertIn("-oClearAllForwardings=yes", cmd)
        self.assertIn('test "$(hostname)" = pc2', cmd[-1])
        self.assertEqual(shlex.split(cmd[-1].split("exec ", 1)[1]), engine.docker + args)
        with patch.dict(os.environ, FORGE_KEY="private"):
            self.assertNotIn("FORGE_KEY", docker_env())

    @patch("runner.lan.work")
    @patch("runner.lan.subprocess.check_output")
    def test_unavailable_engine_never_claims(self, inspect, work):
        stopped = threading.Event()
        inspect.return_value = b"wrong:linux"
        with patch.object(stopped, "wait", side_effect=lambda delay: stopped.set()):
            self.assertEqual(serve(Engine(IMAGE), stopped), 0)
        work.assert_not_called()

    @patch("runner.lan.work")
    @patch("runner.lan.subprocess.check_output")
    def test_revocation_stops(self, inspect, work):
        inspect.return_value = (IMAGE + ":linux\n").encode()
        work.side_effect = HTTPError("https://example.invalid", 401, "", {}, None)
        self.assertEqual(serve(Engine(IMAGE), threading.Event()), 1)
        work.assert_called_once()

    @patch("runner.lan.subprocess.check_output", return_value=(IMAGE + ":linux\n").encode())
    @patch("runner.lan.api")
    def test_bounded_backoff_and_sanitized_logs(self, send, inspect):
        def error(status):
            return HTTPError("https://example.invalid/private", status, "private", {}, None)

        send.side_effect = [
            error(409),
            TimeoutError("private"),
            None,
            IncompleteRead(b"private"),
            error(429),
            error(401),
        ]
        stopped = threading.Event()
        log = io.StringIO()
        with patch.object(stopped, "wait") as wait, redirect_stdout(log):
            self.assertEqual(serve(Engine(IMAGE), stopped), 1)
        delays = [call.args[0] for call in wait.call_args_list]
        self.assertEqual(len(delays), 5)
        self.assertTrue(0.75 <= delays[0] <= 1 and 1.5 <= delays[1] <= 2)
        self.assertEqual(delays[2], 9)
        self.assertTrue(0.75 <= delays[3] <= 1)
        self.assertEqual(delays[4], 25)
        self.assertIn("claim: HTTP 409", log.getvalue())
        self.assertIn("claim: IncompleteRead", log.getvalue())
        self.assertIn("stopped: claim HTTP 401", log.getvalue())
        self.assertNotIn("private", log.getvalue())

    @patch("runner.lan.api", side_effect=TimeoutError("private"))
    def test_result_timeout_not_replayed(self, send):
        with self.assertRaises(ServiceFailure) as failure:
            invoke("result", {"token": "private"})
        self.assertEqual(failure.exception.op, "result")
        self.assertNotIn("private", str(failure.exception))
        send.assert_called_once()

    def test_failed_renewal_cancels_sandbox_and_suppresses_result(self):
        for fields, seconds in [({}, 25), ({"leaseSeconds": 45}, 10)]:
            calls = []

            def call(op, data):
                calls.append(op)
                if op == "claim":
                    return dict(
                        job="fixture",
                        index=0,
                        token="private",
                        problem={"profile": "standard", "timeMs": 3000},
                        sourceHash="hash",
                        source={},
                        test={},
                        **fields,
                    )
                raise TimeoutError()

            def evaluate(*args):
                self.assertTrue(cancelled.get().is_set())
                return {"status": "infra"}

            with (
                patch("runner.__main__.threading.Thread") as thread,
                patch.object(threading.Event, "wait", return_value=False) as wait,
                patch("runner.__main__.evaluate", side_effect=evaluate) as judge,
            ):
                thread.return_value.start.side_effect = lambda: thread.call_args.kwargs["target"]()
                with self.assertRaises(TimeoutError):
                    work(call, {"standard": IMAGE}, {})
                judge.assert_called_once()
                wait.assert_called_once_with(seconds)
            self.assertEqual(calls, ["claim", "heartbeat"])

    @patch.dict(os.environ, FORGE_KEY="fixture", FORGE_URL="http://127.0.0.1:8791")
    @patch("runner.__main__.build_opener")
    def test_lan_short_lease_advertised_only_on_claim(self, build):
        send = build.return_value.open
        send.side_effect = TimeoutError()
        for op in ("claim", "heartbeat", "result"):
            with self.assertRaises(ServiceFailure):
                invoke(op, {})
            headers = dict(send.call_args.args[0].header_items())
            self.assertEqual(headers.get("X-forge-lease"), "short" if op == "claim" else None)
            self.assertEqual(send.call_args.kwargs["timeout"], 12 if op == "heartbeat" else 25)
