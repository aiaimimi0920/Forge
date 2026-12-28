import io
import os
import unittest
from unittest.mock import patch

from runner.__main__ import LanSession
from runner.lan import WindowsPressure, invoke, linux_pressure


def windows_claim_hints():
    """Replay Windows counters through the claim path without contacting an issuer or node."""
    free = 2 * 1024**3
    session = LanSession(WindowsPressure())
    hints = []
    with (
        patch.dict(os.environ, FORGE_KEY="fixture", FORGE_URL="https://example.invalid"),
        patch("runner.lan.windows_sample") as sample,
        patch("time.monotonic") as clock,
        patch.object(session, "send", lambda req, timeout: req.headers.get("X-forge-pressure")),
    ):
        for at, idle, total in [
            (0, 0, 0),
            (2, 20, 200),
            (2.5, 40, 250),
            (3.999, 99, 399),
            (4, 100, 400),
        ]:
            clock.return_value = at
            sample.return_value = free, idle, total
            hints.append(invoke("claim", {}, session=session))
    return hints


def psi(some, full):
    return io.StringIO(
        f"some avg10={some} avg60=99.00 avg300=99.00 total=999\n"
        f"full avg10={full} avg60=99.00 avg300=99.00 total=999\n"
    )


class PressureTests(unittest.TestCase):
    def test_cpu_hint_survives_follow_up_claims_only_until_the_next_sample(self):
        self.assertEqual(windows_claim_hints(), [None, "cpu", "cpu", "cpu", None])

    @patch("runner.lan.windows_sample")
    def test_memory_takes_priority_without_extending_cpu_pressure(self, sample):
        sensor = WindowsPressure()
        free = 2 * 1024**3
        with patch("time.monotonic") as clock:
            for at, available, idle, total, expected in [
                (0, free, 0, 0, None),
                (2, 1, 0, 200, "memory"),
                (2.5, free, 10, 250, "cpu"),
                (3, 1, 30, 300, "memory"),
                (4, free, 50, 400, None),
            ]:
                clock.return_value = at
                sample.return_value = available, idle, total
                self.assertEqual(sensor(), expected)

    @patch("runner.lan.windows_sample")
    def test_invalid_windows_samples_clear_the_previous_busy_hint(self, sample):
        free = 2 * 1024**3
        for bad in [OSError(), (free, 9, 250), (free, 11, 190), (free, 80, 250), (free, 10, 200)]:
            sensor = WindowsPressure()
            at = 4 if bad == (free, 10, 200) else 2.5
            sample.side_effect = [(free, 0, 0), (free, 10, 200), bad, (free, 85, 305)]
            with patch("time.monotonic") as clock:
                for now, expected in [(0, None), (2, "cpu"), (at, None), (at + 0.5, None)]:
                    clock.return_value = now
                    self.assertEqual(sensor(), expected)

    @patch("runner.lan.windows_sample")
    def test_early_poll_does_not_erase_two_second_cpu_window(self, sample):
        sensor = WindowsPressure()
        free = 2 * 1024**3
        sample.side_effect = [(free, 0, 0), (free, 5, 50), (free, 20, 200)]
        with patch("runner.lan.time.monotonic", side_effect=[0, 0.5, 2]):
            self.assertIsNone(sensor())
            self.assertIsNone(sensor())
            self.assertEqual(sensor(), "cpu")

    def test_linux_thresholds_and_scope(self):
        for memory, disk, cpu, reason in [
            ("4.99", "19.99", "49.99", None),
            ("4.99", "19.99", "50.00", "cpu"),
            ("4.99", "20.00", "99.00", "io"),
            ("5.00", "99.00", "99.00", "memory"),
        ]:
            files = [psi("99.00", memory), psi("99.00", disk), psi(cpu, "0.00")]
            with patch("pathlib.Path.open", side_effect=files):
                self.assertEqual(linux_pressure(), reason)

    def test_partial_or_invalid_psi_does_not_stop_claims(self):
        files = [PermissionError(), psi("1.00", "100.01"), psi("60.00", "0.00")]
        with patch("pathlib.Path.open", side_effect=files):
            self.assertEqual(linux_pressure(), "cpu")
        files = [psi("0.00", "nan"), FileNotFoundError(), io.StringIO("invalid")]
        with patch("pathlib.Path.open", side_effect=files):
            self.assertIsNone(linux_pressure())

    @patch("runner.lan.windows_sample")
    def test_windows_memory_and_cpu_windows(self, sample):
        sensor = WindowsPressure()
        minimum = 1536 * 1024 * 1024
        with patch("runner.lan.time.monotonic") as clock:
            for at, free, idle, total, expected in [
                (0, minimum, 0, 10, None),
                (1, minimum, 0, 110, None),
                (3, minimum, 10, 210, "cpu"),
                (6, minimum, 21, 310, None),
                (36, minimum, 22, 410, "cpu"),
                (67, minimum, 22, 510, None),
                (70, minimum, 21, 610, None),
                (73, minimum, 21, 610, None),
                (76, minimum - 1, 21, 710, "memory"),
            ]:
                clock.return_value = at
                sample.return_value = free, idle, total
                self.assertEqual(sensor(), expected)
            sample.side_effect = OSError()
            self.assertIsNone(sensor())
            sample.side_effect = None
            sample.return_value = minimum, 21, 810
            clock.return_value = 79
            self.assertIsNone(sensor())
