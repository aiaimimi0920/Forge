import io
import os
import shlex
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from runner.lan import Engine, read_key, serve
from runner.sandbox import docker_env

IMAGE = "sha256:" + "a" * 64


class LanTests(unittest.TestCase):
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
