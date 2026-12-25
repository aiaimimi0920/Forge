import json
import queue
import subprocess
import threading
import time
import uuid
from contextvars import ContextVar
from importlib.resources import files

GUEST = files(__package__).joinpath("guest.py").read_text(encoding="utf-8")
DEFAULT = "rust:1.98.0-bookworm"
cancelled = ContextVar("cancelled", default=None)
# Optional operator-selected transport. Never derive this from a job or its image.
docker_command = ContextVar("docker_command", default=lambda argv: argv)


def docker_env():
    """Also sent standalone to the Linux peer, before importing the runner."""
    import os
    import re

    allowed = (
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
        "XDG_CONFIG_HOME",
        "DOCKER_CONFIG",
        "DOCKER_CONTEXT",
        "DOCKER_HOST",
    )
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    # Do not silently switch daemons or forward a URL containing credentials.
    host = env.get("DOCKER_HOST")
    if host and not re.fullmatch(r"npipe:////\./pipe/[\w.-]+|unix:///(?!/)[\w./ -]+", host):
        raise ValueError("DOCKER_HOST must be a local Unix socket or named pipe")
    return env


class Failure(Exception):
    def __init__(self, status, reason=""):
        super().__init__(reason)
        self.status = status


class Sandbox:
    def __init__(self, image, request, memory, seconds):
        self.cancel = cancelled.get()
        if self.cancel and self.cancel.is_set():
            raise Failure("infra", "lease lost")
        self.name = "forge-" + uuid.uuid4().hex
        self.deadline = time.monotonic() + seconds + 8
        self.lines = queue.Queue(maxsize=4)
        self.docker_env = docker_env()
        self.command = docker_command.get()
        self.proc = subprocess.Popen(
            self.command(
                [
                    "docker",
                    "run",
                    "--name",
                    self.name,
                    "--rm",
                    "-i",
                    "--pull=never",
                    "--network=none",
                    "--read-only",
                    "--pids-limit=48",
                    "--cpus=1",
                    "--memory=" + str(memory) + "m",
                    "--memory-swap=" + str(memory) + "m",
                    "--ulimit",
                    "nofile=128:128",
                    "--security-opt=no-new-privileges",
                    "--cap-drop=ALL",
                    "--cap-add=SETUID",
                    "--cap-add=SETGID",
                    "--tmpfs",
                    "/tmp:exec,nosuid,nodev,size=128m,mode=1777",
                    "--log-driver=none",
                    "--env",
                    "HOME=/tmp",
                    "--env",
                    "PYTHONHASHSEED=0",
                    "--entrypoint",
                    "python3",
                    image,
                    "-I",
                    "-B",
                    "-c",
                    GUEST,
                ]
            ),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=self.docker_env,
        )
        threading.Thread(target=self._collect, daemon=True).start()
        try:
            self.send(request)
        except BaseException:
            self.close()
            raise

    def _collect(self):
        while True:
            data = self.proc.stdout.readline(24000000)
            self.lines.put(data)
            if not data:
                return

    def send(self, obj):
        try:
            self.proc.stdin.write(json.dumps(obj, ensure_ascii=False).encode() + b"\n")
            self.proc.stdin.flush()
        except BrokenPipeError as e:
            raise Failure("infra", "docker stdin") from e

    def receive(self):
        while True:
            if self.cancel and self.cancel.is_set():
                raise Failure("infra", "lease lost")
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise Failure("timeout")
            try:
                data = self.lines.get(timeout=min(1, remaining))
                break
            except queue.Empty:
                continue
        if not data:
            rc = self.proc.wait(timeout=5)
            raise Failure("memory" if rc == 137 else "infra", "sandbox exit " + str(rc))
        result = json.loads(data)
        if result.get("status", "ok") != "ok":
            raise Failure(result["status"], result.get("error", ""))
        return result

    def close(self):
        try:
            self.proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            result = subprocess.run(
                self.command(["docker", "kill", self.name]),
                capture_output=True,
                stdin=subprocess.DEVNULL,
                timeout=15,
                check=False,
                env=self.docker_env,
            )
            if (
                self.proc.wait(timeout=10)
                and result.returncode
                and b"No such container" not in result.stderr
            ):
                raise Failure("infra", "container cleanup failed")
        self.proc.stdout.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def run(image, request, memory=512, seconds=10):
    with Sandbox(image, request, memory, seconds) as box:
        return box.receive()
