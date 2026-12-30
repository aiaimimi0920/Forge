import os
import subprocess
import unittest
from unittest.mock import patch

from evaluator import verify


class Verify(unittest.TestCase):
    @patch.dict(os.environ, {"DOCKER_CONTEXT": "fixture", "FORGE_KEY": "private"}, clear=True)
    def test_local_engine_only(self):
        for uri in ("ssh://remote", "tcp://host:1234", "npipe:////server/pipe/docker", ""):
            with (
                patch.object(subprocess, "check_output", return_value=uri),
                self.assertRaises(ValueError),
            ):
                verify.pin_local_engine()
        local = "npipe:////./pipe/dockerDesktopLinuxEngine"
        with patch.object(subprocess, "check_output", return_value=local) as probe:
            verify.pin_local_engine()
            self.assertNotIn("FORGE_KEY", probe.call_args.kwargs["env"])
            self.assertNotIn("DOCKER_CONTEXT", os.environ)
            self.assertEqual(os.environ["DOCKER_HOST"], local)
        with (
            patch.object(subprocess, "check_output", return_value="unix:///run/docker.sock"),
            self.assertRaises(ValueError),
        ):
            verify.pin_local_engine()

    def test_stops_on_first_failure_and_drops_diagnostics(self):
        problem = {"cases": [{}, {}, {}]}
        with patch.object(
            verify,
            "evaluate",
            side_effect=[
                {"status": "ok"},
                {"status": "wrong", "diagnostic": "private"},
                {"status": "ok"},
            ],
        ) as run:
            self.assertEqual(verify.check(problem, {}), [{"status": "ok"}, {"status": "wrong"}])
            self.assertEqual(run.call_count, 2)
            verify.check({"cases": [{}]}, {})
            a, b, c = [call.kwargs["cache"] for call in run.call_args_list]
            self.assertIs(a, b)
            self.assertIsNot(a, c)
