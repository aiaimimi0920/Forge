"""One pinned Docker engine: Windows desktop, native Linux or a Linux SSH peer."""

import argparse
import os
import re
import shlex
import signal
import subprocess
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError, URLError

from .__main__ import api, work
from .judge import evaluate
from .sandbox import docker_command, docker_env


class Engine:
    def __init__(self, image, ssh=None, hostname=None, *, native=False):
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
            raise ValueError("pin an image ID")
        self.image = image
        self.ssh = []
        self.guard = ""
        self.docker = ["docker", "--host", "npipe:////./pipe/dockerDesktopLinuxEngine"]
        if native:
            if ssh is not None or hostname is not None:
                raise ValueError("native engine cannot use a remote target")
            self.docker = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
        if ssh is not None or hostname is not None:
            for name in (ssh, hostname):
                if not name or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", name):
                    raise ValueError("expected SSH alias and Linux hostname")
            self.ssh = [
                "ssh",
                "-T",
                "-a",
                "-x",
                "-oBatchMode=yes",
                "-oStrictHostKeyChecking=yes",
                "-oClearAllForwardings=yes",
                "-oConnectTimeout=7",
                "-oServerAliveInterval=10",
                "-oServerAliveCountMax=2",
                "-oControlMaster=no",
                "-oControlPath=none",
                ssh,
            ]
            self.guard = (
                f'test "$(hostname)" = {hostname} && test -S /var/run/docker.sock || exit 70; '
            )
            self.docker = [
                "env",
                "-u",
                "DOCKER_HOST",
                "-u",
                "DOCKER_CONTEXT",
                "/usr/bin/docker",
                "--host",
                "unix:///var/run/docker.sock",
            ]

    def command(self, argv):
        if argv[0] != "docker" or argv[1] not in ("run", "kill"):
            raise ValueError("unexpected Docker operation")
        if argv[1] == "run" and argv[-5] != self.image:
            raise ValueError("unexpected sandbox image")
        cmd = self.docker + argv[1:]
        # Only fixed supervisor arguments go to the shell. Files, cases and
        # checkpoints use the sandbox's existing binary stdin/stdout protocol.
        return self.ssh + [self.guard + "exec " + shlex.join(cmd)] if self.ssh else cmd

    @contextmanager
    def ready(self):
        probe = self.docker + ["image", "inspect", "--format", "{{.Id}}:{{.Os}}", self.image]
        expect = (self.image + ":linux").encode()
        io = dict(env=docker_env(), stderr=subprocess.DEVNULL)
        if not self.ssh:

            def check():
                line = subprocess.check_output(probe, stdin=subprocess.DEVNULL, timeout=12, **io)
                if line.strip() != expect:
                    raise OSError("image unavailable")

            yield check
            return

        # Keep one handshake for idle checks, not one new SSH login per poll.
        loop = (
            self.guard
            + "while read -r tick; do timeout 10 "
            + shlex.join(probe)
            + " || exit 71; done"
        )
        with subprocess.Popen(
            self.ssh + [loop], stdin=subprocess.PIPE, stdout=subprocess.PIPE, **io
        ) as proc:

            def check():
                proc.stdin.write(b"ping\n")
                proc.stdin.flush()
                if proc.stdout.readline(100).rstrip(b"\r\n") != expect:
                    raise OSError("SSH engine unavailable")

            try:
                yield check
            finally:
                if proc.poll() is None:
                    proc.terminate()


def smoke(image):
    result = evaluate(
        {"type": "standard", "timeMs": 3000, "memoryMB": 128},
        {"input": "6", "expected": "36"},
        {"language": "python", "files": {"main.py": "print(int(input()) ** 2)"}},
        image,
    )
    if result["status"] != "ok" or result["score"] != 1:
        raise RuntimeError("sandbox probe: " + result["status"])
    print("sandbox verified", flush=True)


def serve(engine, stopped):
    cache = {}
    while not stopped.is_set():
        try:
            with engine.ready() as check:
                while not stopped.is_set():
                    check()
                    if stopped.is_set():
                        break
                    if not work(api, {"standard": engine.image}, cache):
                        stopped.wait(9)
            break
        except HTTPError as e:
            if e.code not in (409, 429, 500, 502, 503, 504):
                print("stopped: HTTP", e.code, flush=True)
                return 1
        except (OSError, URLError, subprocess.SubprocessError):
            pass
        # Never retry a lease or a result. A new claim is independently guarded.
        print("engine or service unavailable, waiting for next claim", flush=True)
        stopped.wait(25)
    return 0


def read_key(stream):
    # .NET Framework can write its console preamble as soon as the pipe opens.
    line = stream.readline(70).removeprefix(b"\xef\xbb\xbf")
    if not re.fullmatch(rb"[0-9a-f]{64}\r?\n", line):
        raise ValueError("expected private runner credential on stdin")
    return line[:64].decode("ascii")


def supervised(engine):
    key = read_key(sys.stdin.buffer)
    os.environ.update(FORGE_KEY=key, FORGE_URL="production", FORGE_DEPENDENCIES="{}")
    stopped = threading.Event()

    def watch():
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            stopped.set()

    threading.Thread(target=watch, daemon=True).start()
    return serve(engine, stopped)


def service(engine):
    stopped = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    with (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "runner").open("rb") as stream:
        key = read_key(stream)
    os.environ.update(FORGE_KEY=key, FORGE_URL="production", FORGE_DEPENDENCIES="{}")
    return 77 if serve(engine, stopped) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--ssh")
    parser.add_argument("--hostname")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--native-linux", action="store_true")
    args = parser.parse_args()
    engine = Engine(args.image, args.ssh, args.hostname, native=args.native_linux)
    for name in ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"):
        os.environ.pop(name, None)
    docker_command.set(engine.command)
    if args.check:
        with engine.ready() as check:
            check()
            smoke(engine.image)
            check()
        return 0
    return service(engine) if args.native_linux else supervised(engine)


if __name__ == "__main__":
    raise SystemExit(main())
