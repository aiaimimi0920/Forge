"""One pinned Docker engine: Windows desktop, native Linux or a Linux SSH peer."""

import argparse
import json
import os
import random
import re
import shlex
import signal
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from functools import cache, partial
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError

from .__main__ import LanSession, api, work
from .judge import evaluate
from .sandbox import docker_command, docker_env, timings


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


def smoke(image, *, trace=None):
    if trace is None:
        trace = []
    token = timings.set(trace)
    try:
        result = evaluate(
            {"type": "standard", "timeMs": 3000, "memoryMB": 128},
            {"input": "6", "expected": "36"},
            {"language": "python", "files": {"main.py": "print(int(input()) ** 2)"}},
            image,
        )
    finally:
        timings.reset(token)
    print(json.dumps(dict(sandboxes=trace, guestMs=result["ms"])), flush=True)
    if result["status"] != "ok" or result["score"] != 1:
        raise RuntimeError("sandbox probe: " + result["status"])
    print("sandbox verified", flush=True)


class ServiceFailure(OSError):
    def __init__(self, op, error):
        self.op = op
        self.code = error.code if isinstance(error, HTTPError) else None
        cause = (
            error.reason
            if isinstance(error, URLError) and isinstance(error.reason, OSError)
            else error
        )
        self.reason = f"HTTP {self.code}" if self.code else type(cause).__name__
        if not self.code and isinstance(getattr(cause, "errno", None), int):
            self.reason += f" errno={cause.errno}"
        super().__init__(op, self.reason)


def invoke(op, data, *, session=None):
    try:
        return api(op, data, short_lease=True, session=session)
    except (OSError, HTTPException, json.JSONDecodeError, UnicodeDecodeError) as exc:
        # Never include a URL, response body, credential or guest content in service logs.
        failure = ServiceFailure(op, exc)
        if session is not None and (failure.code is None or failure.code >= 500):
            session.recovering_until = time.monotonic() + 300
        raise failure from None


def psi_average(resource, scope):
    # Linux reports percentages. CPU full is not a system-wide contention signal.
    with (Path("/proc/pressure") / resource).open(encoding="ascii") as stream:
        for line in stream:
            match = re.fullmatch(
                rf"{scope} avg10=(\d{{1,3}}\.\d{{2}}) avg60=\d+\.\d+ avg300=\d+\.\d+ total=\d+",
                line.strip(),
            )
            if match and (value := float(match[1])) <= 100:
                return value
    return None


def linux_pressure():
    for resource, scope, threshold in (
        ("memory", "full", 5),
        ("io", "full", 20),
        ("cpu", "some", 50),
    ):
        try:
            value = psi_average(resource, scope)
        except (OSError, UnicodeError):
            continue  # PSI can be disabled or unavailable for only one resource.
        if value is not None and value >= threshold:
            return resource
    return None


@cache
def _windows_api():
    import ctypes as c
    from ctypes import wintypes as w

    class MemoryStatus(c.Structure):
        _fields_ = [
            ("length", w.DWORD),
            ("load", w.DWORD),
            ("total", c.c_uint64),
            ("available", c.c_uint64),
            ("remaining", c.c_uint64 * 5),
        ]

    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.GlobalMemoryStatusEx.argtypes = (c.POINTER(MemoryStatus),)
    kernel.GlobalMemoryStatusEx.restype = w.BOOL
    kernel.GetSystemTimes.argtypes = (c.POINTER(w.FILETIME),) * 3
    kernel.GetSystemTimes.restype = w.BOOL
    return kernel, MemoryStatus


def windows_sample():
    import ctypes as c
    from ctypes import wintypes as w

    kernel, memory_type = _windows_api()
    memory = memory_type(length=c.sizeof(memory_type))
    counters = [w.FILETIME() for _ in range(3)]
    if not kernel.GlobalMemoryStatusEx(c.byref(memory)) or not kernel.GetSystemTimes(
        *(c.byref(value) for value in counters)
    ):
        raise c.WinError(c.get_last_error())
    idle, system, user = [(v.dwHighDateTime << 32) | v.dwLowDateTime for v in counters]
    return memory.available, idle, system + user  # Kernel time already includes idle.


class WindowsPressure:
    def __init__(self):
        self.previous = None
        self.cpu = None

    def __call__(self):
        try:
            available, idle, total = windows_sample()
        except (OSError, ImportError, AttributeError):
            self.previous = None
            self.cpu = None
            return None
        now = time.monotonic()
        memory = "memory" if available < 1536 * 1024 * 1024 else None
        busy = False
        if self.previous is not None:
            at, old_idle, old_total = self.previous
            age, unused, elapsed = now - at, idle - old_idle, total - old_total
            # A follow-up claim is not a new CPU measurement. Neither clear
            # the last reading nor move its deadline on a sub-second poll.
            if 0 <= age < 2 and 0 <= unused <= elapsed:
                return memory or self.cpu
            busy = 2 <= age <= 30 and elapsed > 0 and 0 <= unused * 10 <= elapsed
        self.previous = (now, idle, total)
        self.cpu = "cpu" if busy else None
        return memory or self.cpu


def pressure_sensor(engine):
    # In SSH proxy mode the launcher's load says nothing about the Docker host.
    if not engine or engine.ssh:
        return None
    if sys.platform == "win32":
        return WindowsPressure()
    return linux_pressure if sys.platform == "linux" else None


def serve(engine, stopped):
    session = LanSession(pressure_sensor(engine))
    token = timings.set(session.startups)
    try:
        return _serve(engine, stopped, partial(invoke, session=session), session.builds)
    finally:
        timings.reset(token)
        session.close()


def idle_delays():
    # Split only the first wait. Charge the extra engine check and empty
    # request against the original deadline, not against the next submission.
    deadline = time.monotonic() + 2
    yield 0.5
    yield max(0, deadline - time.monotonic())
    yield 4
    yield 8


def _serve(engine, stopped, call, cache):
    backoff = 1
    while not stopped.is_set():
        idle = iter(())  # Cold start or recovery: no speculative poll.
        phase = "engine"
        try:
            with engine.ready() as check:
                while not stopped.is_set():
                    phase = "engine"
                    check()
                    if stopped.is_set():
                        break
                    phase = "sandbox"
                    worked = work(call, {"standard": engine.image}, cache)
                    backoff = 1
                    if worked:
                        idle = idle_delays()
                    else:
                        stopped.wait(next(idle, 9))
            break
        except (OSError, subprocess.SubprocessError) as exc:
            failure = exc if isinstance(exc, ServiceFailure) else ServiceFailure(phase, exc)
        if failure.code not in (None, 409, 429, 500, 502, 503, 504):
            print("stopped:", failure.op, failure.reason, flush=True)
            return 1
        # Never retry a lease or a result. A new claim is independently guarded.
        if failure.code == 429:
            delay = 25
        else:
            delay = backoff * random.uniform(0.75, 1.0)
            backoff = min(25, backoff * 2)
        print(f"{failure.op}: {failure.reason}; next claim in {delay:.2f}s", flush=True)
        stopped.wait(delay)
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
    parser.add_argument("--io", action="store_true", help="sample Linux host I/O during --check")
    parser.add_argument("--native-linux", action="store_true")
    args = parser.parse_args()
    if args.io and not (args.check and args.native_linux and sys.platform == "linux"):
        parser.error("--io requires --native-linux --check on Linux")
    engine = Engine(args.image, args.ssh, args.hostname, native=args.native_linux)
    for name in ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"):
        os.environ.pop(name, None)
    docker_command.set(engine.command)
    if args.check:
        with engine.ready() as check:
            check()
            if args.io:
                from .io_profile import DiskTrace, disk_for

                root = subprocess.check_output(
                    engine.docker + ["info", "--format", "{{.DockerRootDir}}"],
                    stdin=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    env=docker_env(),
                    timeout=10,
                    text=True,
                ).strip()
                smoke(engine.image, trace=DiskTrace(disk_for(root)))
            else:
                smoke(engine.image)
            check()
        return 0
    return service(engine) if args.native_linux else supervised(engine)


if __name__ == "__main__":
    raise SystemExit(main())
