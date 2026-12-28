"""Real checkpoint handoff from local Docker to an approved Linux SSH host.

Run from the repository root: python -B -m tests.crosshost --help. Only an SSH
stdio channel: neither the Worker port nor any credentials are sent to the peer.
"""

import argparse
import base64
import inspect
import io
import json
import math
import os
import re
import secrets
import shlex
import socket
import subprocess
import threading
import time
import zipfile
from contextlib import ExitStack
from pathlib import Path

from runner.__main__ import work
from runner.calibration import inventory
from runner.sandbox import DEFAULT, docker_env
from tests.continuity import SOURCE
from tests.recovery import client, denied

ROOT = Path(__file__).resolve().parents[1]


def encode(value, limit):
    import json

    line = (json.dumps(value, allow_nan=False, separators=(",", ":")) + "\n").encode("ascii")
    if len(line) > limit:
        raise OSError("oversized SSH frame")
    return line


def send(stream, value, limit=8192):
    stream.write(encode(value, limit))
    stream.flush()


def receive(stream, limit=8192):
    import json

    line = stream.readline(limit + 1)
    if len(line) > limit or not line.endswith(b"\n"):
        raise OSError("truncated or oversized SSH frame")
    try:
        value = json.loads(line.decode("ascii"))
        if encode(value, limit) != line:  # Also rejects duplicate keys and non-finite values.
            raise ValueError
    except (ValueError, RecursionError):
        raise OSError("invalid SSH frame") from None
    return value


def probe(*args):
    import subprocess

    return subprocess.check_output(
        ["docker", *args],
        text=True,
        timeout=10,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        env=docker_env(),
    ).strip()


def check_socket():
    import os
    from pathlib import Path

    # context inspect is a local config lookup. Never probe an unverified daemon.
    endpoint = probe("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
    for uri in {endpoint, os.environ.get("DOCKER_HOST") or endpoint}:
        if not uri.startswith("unix:///") or not Path(uri[7:]).is_socket():
            raise RuntimeError("Linux Docker must use a local Unix socket")


def drive(work, checked, image):
    import time

    deadline = time.monotonic() + 130
    while not work(checked, {"standard": image}, {}):
        if time.monotonic() >= deadline:
            raise TimeoutError("no takeover after lease expiry")
        time.sleep(5)


def peer_rpc(work, image, incoming, outgoing):
    import io
    import threading
    from contextlib import redirect_stdout

    lock = threading.Lock()
    seq, published = 0, False

    def checked(op, data):
        nonlocal seq, published
        with lock:  # work() renews its lease on a second thread.
            seq += 1
            send(outgoing, [seq, op, data])
            reply = receive(incoming)
            if not (
                isinstance(reply, list)
                and len(reply) == 3
                and type(reply[0]) is int
                and reply[:2] == [seq, "ack"]
            ):
                raise OSError("missing SSH acknowledgement")
            if op == "result":
                published = reply[2] == {"state": "done"}
            return reply[2]

    with redirect_stdout(io.StringIO()):  # work() prints its own non-protocol status.
        drive(work, checked, image)
    if not published:
        raise RuntimeError("result not acknowledged")
    send(outgoing, [seq, "closed"])


def linux_peer():
    # Bootstrap from a memfd. No checkout, port, credentials or persistent config.
    import base64
    import os
    import socket
    import sys

    incoming, outgoing = sys.stdin.buffer, sys.stdout.buffer
    expected, image = receive(incoming)
    host = socket.gethostname()
    if host != expected:
        raise RuntimeError("wrong host")
    check_socket()
    engine = probe("info", "--format", "{{.ID}}")
    installed = probe("image", "inspect", "--format", "{{.Id}}", image)
    if not engine or installed != image:
        raise RuntimeError("unexpected daemon or image")
    send(outgoing, ["ready", host, engine, installed])

    with os.fdopen(os.memfd_create("forge-runner"), "wb") as archive:
        archive.write(base64.b64decode(receive(incoming, 131072), validate=True))
        archive.flush()
        sys.path.insert(0, f"/proc/self/fd/{archive.fileno()}")
        from runner.__main__ import work

        peer_rpc(work, image, incoming, outgoing)


def bundle(*, include_lan=False, include_startup=False):
    buf = io.BytesIO()
    modules = ("__init__", "__main__", "calibration", "guest", "judge", "sandbox")
    if include_lan:
        modules += ("lan", "io_profile")
    with zipfile.ZipFile(buf, "w") as archive:
        names = [f"runner/{module}.py" for module in modules]
        if include_startup:
            names.extend(("tests/__init__.py", "tests/startup_profile.py"))
        for name in names:
            path = ROOT / name
            if path.resolve() != path:
                raise ValueError("unexpected runner module path")
            archive.writestr(name, path.read_bytes())
    return base64.b64encode(buf.getvalue()).decode("ascii")


def validate_report(report, saved):
    numbers = {"score", "ms", "cpu", "memory", "p95", "p99"}
    if not isinstance(report, dict) or set(report) != numbers | {"status", "metrics"}:
        raise ValueError("bad report fields")
    for name in numbers:
        x = report[name]
        if type(x) not in (int, float) or not (0 <= x <= 1e12 and math.isfinite(x)):
            raise ValueError("bad measurement")
    if not (
        report["status"] == "ok"
        and report["score"] == 1
        and report["metrics"] == {"jitter": 0}
        and type(report["metrics"]["jitter"]) in (int, float)
        and saved["ms"] < report["ms"] == report["p95"] == report["p99"] <= 3000
        and report["cpu"] >= saved["cpu"]
        and report["memory"] >= saved["memory"]
    ):
        raise ValueError("unexpected cumulative score")


def successor(call, image, saved, prove):
    """One synthetic job. Never pass a remote operation name or token to the Worker."""
    hello = inventory({"standard": image})
    if hello["dependencies"]:
        raise ValueError("requires the standard profile without additional dependencies")
    # Non-credential correlation marker: the real lease stays in this closure.
    handle = dict(job=saved["job"], index=0, token="stdio:1")
    resume = {k: saved[k] for k in ("step", "state", "ms", "cpu", "memory")}
    lease = None
    finished = False

    def checked(op, data):
        nonlocal lease, finished
        if finished or not isinstance(data, dict):
            raise ValueError("unexpected runner request")
        if lease is None:
            if op != "claim" or data != hello or data["segmented"] is not True:
                raise ValueError("expected pinned claim")
            task = call("claim", hello)
            if task is None:
                return None
            if not (
                task["job"] == saved["job"]
                and type(task["index"]) is int
                and task["index"] == 0
                and re.fullmatch(r"[0-9a-f]{64}", task["token"])
                and task["token"] != saved["token"]
                and task["resume"] == resume
                and task["stage"] == "official"
                and task["source"] == dict(language="python", files={"main.py": SOURCE}, params={})
                and re.fullmatch(r"[0-9a-f]{64}", task["sourceHash"])
            ):
                raise ValueError("unexpected job, lease or checkpoint")
            problem = {
                k: task["problem"][k] for k in ("type", "steps", "profile", "timeMs", "memoryMB")
            }
            test = {k: task["test"][k] for k in ("input", "expected")}
            if problem != dict(
                type="standard", steps=2, profile="standard", timeMs=3000, memoryMB=256
            ) or test != dict(input="41", expected="42"):
                raise ValueError("unexpected synthetic problem")
            lease = {k: task[k] for k in handle}
            return dict(
                **handle,
                problem=problem,
                test=test,
                resume=task["resume"],
                source=task["source"],
                sourceHash=task["sourceHash"],
            )

        if type(data.get("index")) is not int or any(data.get(k) != v for k, v in handle.items()):
            raise ValueError("wrong job, index or lease handle")
        if op == "heartbeat" and set(data) == set(handle):
            call("heartbeat", lease)
            return None
        if op != "result" or set(data) != set(handle) | {"report"}:
            raise ValueError("unsupported or out-of-order operation")
        report = data["report"]
        validate_report(report, saved)
        prove(report)
        finished = True
        if call("result", dict(**lease, report=report)) != {"state": "done"}:
            raise RuntimeError("Worker did not accept the result")
        return {"state": "done"}

    return checked


def serve(incoming, outgoing, checked):
    for seq in range(1, 41):
        request = receive(incoming)
        if not (
            isinstance(request, list)
            and len(request) == 3
            and type(request[0]) is int
            and request[0] == seq
            and request[1] in ("claim", "heartbeat", "result")
        ):
            raise ValueError("unexpected SSH request")
        _, op, data = request
        send(outgoing, [seq, "ack", checked(op, data)])
        if op == "result":
            if receive(incoming) != [seq, "closed"]:
                raise ValueError("missing peer acknowledgement")
            return
    raise RuntimeError("SSH frame budget exceeded")


def ssh_takeover(args, checked):
    engine = probe("info", "--format", "{{.ID}}")
    if not engine or args.expect_hostname.casefold() == socket.gethostname().casefold():
        raise ValueError("expected distinct hosts and Docker daemons")
    helpers = (encode, send, receive, docker_env, probe, check_socket, drive, peer_rpc, linux_peer)
    launcher = "\n".join(map(inspect.getsource, helpers)) + "\nlinux_peer()"
    cmd = [
        "ssh",
        "-T",
        "-a",
        "-x",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oClearAllForwardings=yes",
        "-oPermitLocalCommand=no",
        "-oUpdateHostKeys=no",
        "-oControlPath=none",
        "-oConnectTimeout=15",
        "-oServerAliveInterval=15",
        "-oServerAliveCountMax=2",
        args.ssh,
        "python3 -I -B -u -c " + shlex.quote(launcher),
    ]
    allowed = {
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "USERPROFILE",
        "HOME",
        "SSH_AUTH_SOCK",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "TEMP",
        "TMP",
    }
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    with subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env
    ) as proc:
        watchdog = threading.Timer(200, proc.kill)
        watchdog.start()
        try:
            send(proc.stdin, [args.expect_hostname, args.remote_image])
            ready = receive(proc.stdout)
            if not (
                isinstance(ready, list)
                and len(ready) == 4
                and ready[:2] == ["ready", args.expect_hostname]
                and isinstance(ready[2], str)
                and ready[2]
                and ready[2] != engine
                and ready[3] == args.remote_image
            ):
                raise RuntimeError("unexpected SSH peer, daemon or image")
            send(proc.stdin, bundle(), 131072)
            serve(proc.stdout, proc.stdin, checked)
            if proc.wait(timeout=15) or proc.stdout.read(1):
                raise RuntimeError("remote runner did not confirm publication")
        finally:
            watchdog.cancel()
            if proc.poll() is None:
                proc.kill()


def exercise(args, cleanup):
    ref = args.local_image or json.loads(os.environ.get("FORGE_IMAGES", "{}")).get(
        "standard", DEFAULT
    )
    if not isinstance(ref, str) or not ref or ref.startswith("-"):
        raise ValueError("invalid local image")
    image = probe("image", "inspect", "--format", "{{.Id}}", ref)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image) or (args.local_image and image != ref):
        raise ValueError("unexpected local image")
    dev = (ROOT / ".dev.vars").read_text(encoding="utf-8")
    admin = client(dev.split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    title = "跨机接管" if args.ssh else "单机接管演练"
    project = admin(
        "project", name=title + " · " + secrets.token_hex(4), language="python", public=False
    )["id"]
    problem = dict(
        title="跨机两段递增",
        code="Handoff",
        type="standard",
        statement="increment",
        steps=2,
        cases=[dict(tier="official", input="41", expected="42")],
    )
    draft = admin("draft", project=project, problem=problem)
    version = admin("publish", id=draft["id"], rev=draft["rev"])
    arena = admin("arena", version=version["id"], title="租约接管", sharing="private")["id"]
    job = admin("submit", arena=arena, language="python", files={"main.py": SOURCE})["id"]

    def cancel_pending():
        if admin("job", id=job)["state"] in ("queued", "running"):
            admin("cancel", id=job)

    cleanup.callback(cancel_pending)

    def revoke(node):
        revoked = admin("revoke", id=node["id"])
        assert revoked["revoked"]
        denied(401, client(node["token"]), "me")

    def grant(name):
        node = admin(
            "access",
            project=project,
            name=name,
            role="runner",
            trusted=True,
            languages=["python"],
            types=["standard"],
            profiles=["standard"],
        )
        cleanup.callback(revoke, node)
        return node

    first, second = grant("origin"), grant("successor")
    origin = client(first["token"])
    saved = {}

    class Disconnected(Exception):
        pass

    def disconnect(op, data):
        result = origin(op, data)
        if op == "claim":
            assert result["job"] == job and result["index"] == 0 and not result.get("resume")
        if op == "checkpoint":
            saved.update(data)
            raise Disconnected
        return result

    start = time.monotonic()
    try:
        work(disconnect, {"standard": image}, {})
    except Disconnected:
        pass
    assert saved["state"] == "42" and saved["step"] == 1 and saved["ms"] > 0
    denied(422, origin, "checkpoint", saved)
    print(
        f"project={project} job={job} checkpoint saved; waiting for real lease expiry", flush=True
    )
    measured = {}

    def prove(report):
        assert time.monotonic() - start >= 90
        # Test the old lease while its successor is live, not just after the job is terminal.
        lease = {k: saved[k] for k in ("job", "index", "token")}
        denied(409, origin, "heartbeat", lease)
        denied(409, origin, "checkpoint", saved)
        denied(409, origin, "result", dict(**lease, report=report))
        measured.update(report)

    checked = successor(client(second["token"]), args.remote_image or image, saved, prove)
    if args.ssh:
        ssh_takeover(args, checked)
    else:
        drive(work, checked, image)
    done = admin("job", id=job)
    assert done["state"] == "done" and done["completed"] == done["total"] == 1
    (detail,) = done["details"]
    assert detail["runner"] == second["id"] and detail["status"] == "ok"
    assert measured and all(detail[k] == v for k, v in measured.items())
    scores = done["scores"]
    assert scores["score"] == 1 and scores["ms"] > saved["ms"]
    assert all(scores[k] == detail[k] for k in scores)
    assert all(scores[k] >= saved[k] for k in ("cpu", "memory"))
    board = admin("board", id=arena)
    assert board["ranks"]["score"] == [job] and board["rows"][0]["scores"] == scores
    audit = admin("audit", project=project)["events"]
    writes = [(e["operation"], e["actor"]) for e in reversed(audit) if e["target"] == job]
    assert writes == [("submit", "admin"), ("checkpoint", first["id"]), ("result", second["id"])]
    print(f"project={project} score=1 ms={scores['ms']:.3f} board and stale writes verified")


def main():
    if not __debug__:
        raise RuntimeError("run without -O; acceptance checks require assertions")
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--ssh", help="trusted Linux SSH alias with a known host key")
    mode.add_argument("--local-rehearsal", action="store_true", help="not cross-host acceptance")
    parser.add_argument("--expect-hostname", help="required exact Linux hostname for SSH")
    parser.add_argument("--remote-image", help="installed Linux Python image: sha256:<64 hex>")
    parser.add_argument("--local-image", help="installed local image ID; defaults to runner config")
    args = parser.parse_args()
    host = r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}"
    if args.ssh is not None and not (
        re.fullmatch(host, args.ssh)
        and re.fullmatch(host, args.expect_hostname or "")
        and args.remote_image
    ):
        parser.error("provide a safe SSH alias, --expect-hostname and --remote-image")
    if args.local_rehearsal and (args.remote_image is not None or args.expect_hostname is not None):
        parser.error("remote options require --ssh")
    for image in (args.local_image, args.remote_image):
        if image is not None and not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
            parser.error("expected an immutable sha256 image ID")
    try:
        with ExitStack() as cleanup:
            exercise(args, cleanup)
    except Exception as err:
        # Neither raw SSH output, Worker responses nor subprocess arguments belong in logs.
        raise SystemExit(
            f"acceptance failed ({type(err).__name__}); check project cleanup"
        ) from None
    print("SSH cross-host" if args.ssh else "LOCAL rehearsal only", "passed; both keys revoked")


if __name__ == "__main__":
    main()
