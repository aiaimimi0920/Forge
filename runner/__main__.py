import argparse
import json
import os
import select
import ssl
import subprocess
import threading
import time
from http.client import HTTPSConnection
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

from .calibration import calibrate, inventory
from .judge import evaluate
from .sandbox import DEFAULT, cancelled, docker_env


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class LanHTTPS(HTTPSHandler):
    """Fail over slow addresses before handing a connected socket to urllib."""

    @staticmethod
    def connect(host, *, timeout):
        # The socket timeout is per address, not a deadline for all DNS answers.
        # Only retry connection setup. No HTTP headers or body have been sent yet.
        started = time.monotonic()
        for attempt in range(2):
            conn = HTTPSConnection(host, timeout=min(3, timeout))
            try:
                conn.connect()
                conn.sock.settimeout(timeout)
                conn.timeout = timeout
                return conn
            except OSError as exc:
                conn.close()
                if attempt or isinstance(exc, ssl.SSLError) or time.monotonic() - started >= 8:
                    raise

    def https_open(self, req):
        return self.do_open(self.connect, req)


class LanSession:
    """One idle TLS socket. A concurrent heartbeat never waits for a checkpoint."""

    def __init__(self):
        self.lock = threading.Lock()
        self.idle = None
        self.recovering_until = 0

    def take(self):
        with self.lock:
            idle, self.idle = self.idle, None
            return idle

    def close(self):
        idle = self.take()
        if idle:
            idle[2].close()

    def acquire(self, host, timeout):
        idle = self.take()
        if idle:
            origin, saved, conn = idle
            try:
                if (
                    origin == host
                    and time.monotonic() - saved < 25
                    and conn.sock
                    and not select.select([conn.sock], [], [], 0)[0]
                ):
                    conn.sock.settimeout(timeout)
                    conn.timeout = timeout
                    return conn
            except (OSError, ValueError):
                # The peer closed an idle socket. No request has been sent.
                pass
            conn.close()
        return LanHTTPS.connect(host, timeout=timeout)

    def send(self, req, timeout):
        conn = self.acquire(req.host, timeout)
        try:
            conn.request(
                req.get_method(), req.selector, body=req.data, headers=dict(req.header_items())
            )
            with conn.getresponse() as response:
                if response.status != 200:
                    raise HTTPError(req.full_url, response.status, "Runner HTTP error", {}, None)
                result = json.loads(response.read())
                reusable = not response.will_close and conn.sock is not None
            if reusable:
                with self.lock:
                    if self.idle is None:
                        self.idle = (req.host, time.monotonic(), conn)
                        conn = None
            return result
        finally:
            if conn is not None:
                conn.close()


def api(op, payload, *, short_lease=False, session=None):
    url = os.environ.get("FORGE_URL", "http://127.0.0.1:8791")
    if url == "production":
        url = "https://forge.aiaimimi.com"
    u = urlparse(url)
    if (
        not u.hostname
        or u.username is not None
        or u.password is not None
        or u.path not in ("", "/")
        or u.query
        or u.fragment
    ):
        raise ValueError("origin required")
    if u.scheme != "https" and (
        u.scheme != "http" or u.hostname not in ("127.0.0.1", "localhost", "::1")
    ):
        raise ValueError("HTTPS required")
    req = Request(
        url.rstrip("/") + "/api/" + op,
        json.dumps(payload).encode(),
        headers={
            "Content-Type": "application/json",
            "User-Agent": "Forge-Runner/0.1",
            "Authorization": "Bearer " + os.environ["FORGE_KEY"],
            **({"X-Forge-Lease": "short"} if short_lease and op == "claim" else {}),
        },
    )
    timeout = 12 if short_lease and op == "heartbeat" else 25
    if short_lease and session is not None:
        if op == "claim" and time.monotonic() < session.recovering_until:
            req.add_header("X-Forge-Link", "recovering")
        if u.scheme == "https":
            return session.send(req, timeout)
    handlers = [ProxyHandler({}), NoRedirect()]
    if short_lease and u.scheme == "https":
        handlers.append(LanHTTPS())
    with build_opener(*handlers).open(req, timeout=timeout) as r:
        return json.load(r)


def work(call, profiles, cache):
    hello = inventory(profiles)
    dependencies = hello["dependencies"]
    task = call("claim", hello)
    if not task:
        return False
    lease = {k: task[k] for k in ("job", "index", "token")}
    stop = threading.Event()
    lost = threading.Event()
    renewal_error = None

    def renew():
        nonlocal renewal_error
        interval = 10 if task.get("leaseSeconds") == 45 else 25
        while not stop.wait(interval):
            try:
                call("heartbeat", lease)
            except Exception as exc:
                # Cancel the sandbox first, then surface the failure on the main thread.
                renewal_error = exc
                lost.set()
                return

    t = threading.Thread(target=renew, daemon=True)
    t.start()
    context = cancelled.set(lost)
    try:
        p = task["problem"]
        if sorted(p.get("dependencies", [])) != sorted(dependencies.get(p["profile"], [])):
            raise ValueError("profile mismatch")
        image = profiles[p["profile"]]
        cache_key = (
            image,
            task["sourceHash"],
            json.dumps(p.get("sdk")),
            p["timeMs"],
            tuple(p.get("dependencies", [])),
        )

        def save(frame):
            call("checkpoint", dict(**lease, **frame))

        report = evaluate(
            p, task["test"], task["source"], image, cache, cache_key, task.get("resume"), save
        )
    finally:
        cancelled.reset(context)
        stop.set()
        t.join()
    if renewal_error is not None:
        raise renewal_error
    call("result", dict(**lease, report=report))
    print(task["job"], task["index"], report["status"], flush=True)
    return True


def images():
    tags = json.loads(os.environ.get("FORGE_IMAGES", json.dumps({"standard": DEFAULT})))
    env = docker_env()
    return {
        k: subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", v],
            text=True,
            timeout=10,
            stdin=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            env=env,
        ).strip()
        for k, v in tags.items()
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--calibrate", metavar="PROFILE")
    args = parser.parse_args()
    cache = {}
    profiles = images()
    if args.calibrate:
        record = calibrate(api, profiles, args.calibrate)
        print(json.dumps(record))
        raise SystemExit(0 if record["stable"] else 1)
    while True:
        try:
            worked = work(api, profiles, cache)
        except HTTPError as e:
            if e.code not in (409, 429, 503) or args.once:
                raise
            worked = False
        except (URLError, TimeoutError):
            if args.once:
                raise
            print("connection unavailable", flush=True)
            worked = False
        if args.once:
            break
        if not worked:
            time.sleep(5)
