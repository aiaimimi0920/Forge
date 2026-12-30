"""Trusted supervisor sent as python -I -c. No Docker API, host paths or credentials."""

import base64
import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path


def emit(**obj):
    print(json.dumps(obj, allow_nan=False), flush=True)


def install(files):
    for name, text in files.items():
        path = Path(name)
        if path.is_absolute() or ".." in path.parts or not path.parts:
            raise ValueError("path")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def set_limits():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16777216, 16777216))


def main():
    set_limits()
    # Only the trusted supervisor owns this stream. Do not accept a payload
    # until the host has observed that the container actually started.
    print("ready", flush=True)
    request = json.loads(sys.stdin.buffer.readline())
    os.chdir("/tmp")
    os.mkdir("work", 0o755)
    os.chdir("work")
    mode = request["mode"]
    if mode == "build":
        install(request["files"])
        lang = request["language"]
        if lang == "python":
            compile(Path("main.py").read_text(encoding="utf-8"), "main.py", "exec")
            emit(ok=True, binary="")
            return
        os.mkdir("/tmp/out", 0o755)
        os.chmod("/tmp/out", 0o777)
        binary = "/tmp/out/app"
        command = (
            ["rustc", "--edition=2024", "-O", "main.rs"]
            if lang == "rust"
            else [
                "g++",
                "-std=c++20",
                "-O2",
                "-I.",
                *sorted("./" + n for n in request["files"] if n.endswith(".cpp")),
            ]
        )
        for name in request.get("libraries", []):
            if not name.isascii() or not name.isidentifier():
                raise ValueError("invalid library name")
            if lang == "cpp":
                command.append("-l" + name)
            else:
                command.extend(["--extern", name + "=/opt/forge/lib/lib" + name + ".rlib"])
        with open("/tmp/errors", "wb") as errors:
            result = subprocess.run(
                command + ["-o", binary],
                stdin=subprocess.DEVNULL,
                user=65534,
                group=65534,
                extra_groups=[],
                stdout=errors,
                stderr=errors,
                check=False,
            )
        if result.returncode:
            emit(ok=False, error=Path("/tmp/errors").read_bytes()[:3000].decode(errors="replace"))
        else:
            with os.fdopen(os.open(binary, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                emit(ok=True, binary=base64.b64encode(f.read(16777216)).decode())
        return
    if request.get("binary"):
        Path("app").write_bytes(base64.b64decode(request["binary"], validate=True))
        os.chmod("app", 0o555)
        command = ["./app"]
    else:
        install(request["files"])
        if request.get("checkSyntax"):
            try:
                compile(Path("main.py").read_text(encoding="utf-8"), "main.py", "exec")
            except (SyntaxError, ValueError, OSError) as e:
                emit(ok=False, status="compile", error=str(e)[:2048])
                return
        command = ["python3", "-B", "-u", "main.py"]
    os.environ["FORGE_PARAMS"] = json.dumps(request.get("params", {}))
    import threading

    limit = request.get("timeMs", 30000)

    def expired():
        emit(status="timeout", error="program time limit exceeded")
        os._exit(0)

    timer = threading.Timer(limit / 1000, expired)
    timer.daemon = True
    start = time.monotonic()
    child = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        user=65534,
        group=65534,
        extra_groups=[],
    )
    timer.start()
    if mode == "talk":
        for line in sys.stdin.buffer:
            item = json.loads(line)
            if item is None:
                break
            child.stdin.write((item + "\n").encode())
            child.stdin.flush()
            data = child.stdout.readline(65537)
            if not data or len(data) > 65536:
                emit(status="output" if data else "runtime")
                return
            emit(line=data.decode().rstrip("\r\n"))
        child.stdin.close()
        data = child.stdout.read(1)
        if data:
            emit(status="output")
            return
    else:
        # Feed through a pipe; no shared filename between supervisor and candidate.
        def feed():
            try:
                child.stdin.write(request["input"].encode())
                child.stdin.close()
            except BrokenPipeError:
                pass

        thread = threading.Thread(target=feed, daemon=True)
        thread.start()
        data = child.stdout.read(262145)
        if len(data) > 262144:
            emit(status="output")
            return
    rc = child.wait()
    timer.cancel()
    elapsed = (time.monotonic() - start) * 1000
    # The timer thread may itself have been descheduled on a busy host.
    if elapsed > limit:
        expired()
    stats = resource.getrusage(resource.RUSAGE_CHILDREN)
    emit(
        status="ok" if rc == 0 else ("memory" if rc == -9 else "runtime"),
        output=data.decode(errors="replace"),
        ms=elapsed,
        memory=stats.ru_maxrss,
        cpu=1000 * (stats.ru_utime + stats.ru_stime),
    )


try:
    main()
except (ValueError, OSError, SyntaxError, subprocess.SubprocessError) as e:
    emit(ok=False, status="runtime", error=str(e)[:2048])
