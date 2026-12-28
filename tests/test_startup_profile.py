import io
import threading
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

from runner import io_profile, lan, sandbox
from tests.startup_profile import profile

BLOCK = "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17"
PSI = "some avg10=1.00 total=300\nfull avg10=0.20 total=200\n"


class StartupProfile(unittest.TestCase):
    def test_block_stat_uses_completed_io_not_merges_or_inflight(self):
        self.assertEqual(
            io_profile.parse(BLOCK, PSI),
            dict(reads=1, writes=5, busyMs=10, flushes=16, flushMs=17, someUs=300, fullUs=200),
        )
        for block, psi in [
            (BLOCK[:-3], PSI),
            (BLOCK + " -1", PSI),
            (BLOCK, PSI.splitlines()[0]),
            (BLOCK, PSI * 2),
            (BLOCK, PSI.replace("300", "bad")),
        ]:
            with self.assertRaises(ValueError):
                io_profile.parse(block, psi)

    def test_each_window_starts_at_previous_close_and_rejects_resets(self):
        samples = [dict(flushMs=n) for n in [40, 45, 53, 20]]
        with (
            patch.object(io_profile, "counters", side_effect=samples),
            patch("time.monotonic", side_effect=[0, 1, 1.5, 2]),
        ):
            trace = io_profile.DiskTrace("private")
            trace.append({"mode": "build"})
            trace.append({"mode": "run"})
            with self.assertRaisesRegex(ValueError, "reset"):
                trace.append({})
        self.assertEqual(trace[0]["hostIo"], dict(windowMs=1000, flushMs=5))
        self.assertEqual(trace[1]["hostIo"], dict(windowMs=500, flushMs=8))
        self.assertNotIn("private", str(trace))

    def test_disk_probe_never_enters_service_or_proxy_mode(self):
        for flags in [["--native-linux"], ["--check"]]:
            with (
                patch("sys.argv", ["runner", "--image", "fixture", "--io", *flags]),
                patch("sys.platform", "linux"),
                patch.object(lan, "Engine") as engine,
                redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as error,
            ):
                lan.main()
            self.assertEqual(error.exception.code, 2)
            engine.assert_not_called()

    def test_overlap_waits_for_cleanup_and_checks_lease_again_before_payload(self):
        for failure in (None, "cleanup", "lease"):
            launched = threading.Event()
            events = []

            class Fake:
                def __init__(self, image, request, memory, seconds):
                    self.mode = request["mode"]
                    if self.mode == "run":
                        launched.set()
                    self.send(request)

                def __enter__(self):
                    return self

                def _remaining(self):
                    if self.mode == "run" and failure == "lease":
                        raise sandbox.Failure("infra", "lease")

                def receive(self):
                    return {"ok": True}

                def send(self, request):
                    events.append(self.mode)

                def close(self):
                    if self.mode == "build":
                        if not launched.wait(3):
                            raise AssertionError("no overlap")
                        events.append("reaped")
                        if failure == "cleanup":
                            raise sandbox.Failure("infra", "cleanup")

            with patch.object(sandbox, "Sandbox", Fake), profile(None, True):
                sandbox.run("fixture", {"mode": "build"})
                if failure:
                    with self.assertRaisesRegex(sandbox.Failure, failure):
                        sandbox.run("fixture", {"mode": "run"})
                else:
                    sandbox.run("fixture", {"mode": "run"})
            self.assertEqual(events, ["build", "reaped"] + ([] if failure else ["run"]))
