"""Offline checks of Docker CLI process boundaries; all credentials are synthetic."""

import inspect
import os
import shlex
import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from evaluator import sandbox

LOCAL = {
    "PATH": "/usr/bin",
    "HOME": "/home/fixture",
    "SYSTEMROOT": r"C:\Windows",
    "USERPROFILE": r"C:\Users\fixture",
    "DOCKER_CONTEXT": "rootless",
    "DOCKER_CONFIG": "/home/fixture/.docker",
    "DOCKER_HOST": "unix:///run/user/1000/docker.sock",
    "XDG_RUNTIME_DIR": "/run/user/1000",
}
PRIVATE = """
    FORGE_KEY FORGE_ADMIN_KEY FORGE_URL FORGE_DEPENDENCIES GITHUB_TOKEN GH_TOKEN
    CLOUDFLARE_API_TOKEN CF_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY SSH_AUTH_SOCK
    HTTP_PROXY https_proxy ALL_PROXY NO_PROXY DOCKER_AUTH_CONFIG DOCKER_AUTH
    DOCKER_CUSTOM_HEADERS DOCKER_CERT_PATH DOCKER_TLS_VERIFY UNLISTED
""".split()


class DockerEnvironment(unittest.TestCase):
    def setUp(self):
        self.parent = LOCAL | dict.fromkeys(PRIVATE, "fixture-secret")
        self.parent["FORGE_IMAGES"] = '{"standard":"fixture:1"}'
        self.enterContext(patch.object(os, "environ", self.parent.copy()))

    def test_run_and_cleanup_share_only_local_settings(self):
        with (
            patch.object(subprocess, "Popen") as launch,
            patch.object(subprocess, "run") as kill,
            patch.object(sandbox.threading, "Thread"),
            patch.object(sandbox.Sandbox, "_read", return_value=b"ready\n"),
        ):
            launch.return_value.wait.side_effect = [subprocess.TimeoutExpired("docker", 5), 0]
            with sandbox.Sandbox("fixture:1", {"mode": "run"}, 256, 1) as box:
                self.assertEqual(os.environ, self.parent)
                os.environ["DOCKER_CONTEXT"] = "changed-after-launch"
        self.assertEqual(launch.call_args.args[0][:2], ["docker", "run"])
        self.assertIn("--pull=never", launch.call_args.args[0])
        self.assertIn("--network=none", launch.call_args.args[0])
        self.assertEqual(kill.call_args.args[0], ["docker", "kill", box.name])
        self.assertEqual(kill.call_args.kwargs["stdin"], subprocess.DEVNULL)
        for call in (launch.call_args, kill.call_args):
            self.assertEqual(call.kwargs["env"], LOCAL)
            self.assertNotIn("fixture-secret", str(call.args))

    def test_local_pipe_supported_and_unsafe_host_rejected_without_disclosure(self):
        pipe = "npipe:////./pipe/dockerDesktopLinuxEngine"
        os.environ["DOCKER_HOST"] = pipe
        self.assertEqual(sandbox.docker_env(), dict(LOCAL, DOCKER_HOST=pipe))
        with patch.object(subprocess, "check_output") as probe:
            for host in (
                "ssh://user:fixture-secret@remote",
                "tcp://remote:2376",
                "npipe:////remote/pipe/docker_engine",
                "unix:///docker.sock?auth=fixture-secret",
            ):
                os.environ["DOCKER_HOST"] = host
                with self.assertRaises(ValueError) as failure:
                    sandbox.docker_env()
                self.assertNotIn(host, str(failure.exception))
                self.assertNotIn("fixture-secret", str(failure.exception))
            probe.assert_not_called()
