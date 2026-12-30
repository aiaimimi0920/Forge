import json
import hashlib
import re
import sqlite3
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
timings = ContextVar("timings", default=None)
STARTUP_SECONDS = 8
startup_budget = ContextVar('startup_budget', default=STARTUP_SECONDS)
STALLED_EXIT_SECONDS = 0.25
# Optional operator-selected transport. Never derive this from a job or its image.
docker_command = ContextVar("docker_command", default=lambda argv: argv)
pool = ContextVar("pool", default=None)


class SandboxPool:
    """Only never-started containers. The ticket DB is private to the adapter, not the guest."""

    def __init__(self, ledger, limit):
        self.ledger = ledger
        self.limit = limit
        self.command = docker_command.get()
        self.env = docker_env()

    def _connect(self):
        db = sqlite3.connect(self.ledger, timeout=2)
        db.execute("CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, spec TEXT, expires INTEGER)")
        return db

    def _invoke(self, args):
        return subprocess.run(self.command(["docker", *args]), stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, env=self.env)

    def _owned(self, cid, spec):
        if not re.fullmatch('[a-f0-9]{64}', cid):
            return False
        fmt = '{{.State.Status}} {{.Name}} {{index .Config.Labels "forge.pool"}}'
        result = self._invoke(['inspect', '--type=container', '--format', fmt, cid])
        return result.returncode == 0 and bool(re.fullmatch(
            r'created /forge-warm-[a-f0-9]{32} ' + re.escape(spec), result.stdout.decode('ascii').strip()))

    def drain(self, *, expired_only=False):
        db = self._connect()
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                rows = db.execute('SELECT id, spec FROM tickets WHERE expires<=?',
                                  (time.time() if expired_only else 2**62,)).fetchall()
                db.executemany('DELETE FROM tickets WHERE id=?', [(cid,) for cid, _ in rows])
        finally:
            db.close()
        for cid, spec in rows:
            if self._owned(cid, spec) and self._invoke(['rm', cid]).returncode:
                raise Failure('infra', 'sandbox pool cleanup failed')

    def claim(self, args):
        # Include the pinned daemon, complete guest source and every sandbox restriction.
        spec = hashlib.sha256(json.dumps([self.env["DOCKER_HOST"], args]).encode()).hexdigest()
        db = self._connect()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT id FROM tickets WHERE spec=? AND expires>? AND length(id)=64 "
                                 "ORDER BY expires LIMIT 1", (spec, time.time())).fetchone()
                if row:
                    db.execute("DELETE FROM tickets WHERE id=?", row)
        finally:
            db.close()
        self.next_spec = (spec, args)
        if row and self._owned(row[0], spec):
            return row[0]
        return None

    def _replenish(self, spec, args):
        self.drain(expired_only=True)
        reservation = uuid.uuid4().hex
        db = self._connect()
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                count = db.execute('SELECT count(*) FROM tickets').fetchone()[0]
                if count < self.limit:
                    db.execute('INSERT INTO tickets VALUES(?,?,?)', (reservation, spec, time.time()+30))
            if count >= self.limit:
                return
            created = self._invoke(['create', '--name', 'forge-warm-'+reservation, '--label', 'forge.pool='+spec, *args])
            cid = created.stdout.decode('ascii').strip()
            if created.returncode == 0 and re.fullmatch('[a-f0-9]{64}', cid):
                try:
                    with db:
                        if db.execute('UPDATE tickets SET id=?,expires=? WHERE id=?',
                                      (cid, time.time()+900, reservation)).rowcount == 1:
                            return
                except sqlite3.Error:
                    self._invoke(['rm', cid])
                    raise
                self._invoke(['rm', cid])
            else:
                with db:
                    db.execute('DELETE FROM tickets WHERE id=?', (reservation,))
        finally:
            db.close()


def docker_env():
    """Pass only local Docker settings; never forward control-plane credentials."""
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
        self.mode = request["mode"]
        self.started = time.monotonic()
        self.ready = None
        self.startup_expired = False
        self.deadline = self.started + startup_budget.get()
        self.lines = queue.Queue(maxsize=4)
        self.docker_env = docker_env()
        self.command = docker_command.get()
        args = [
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
        warm = pool.get().claim(args) if pool.get() else None
        self.precreated = bool(warm)
        if warm:
            self.name = warm
            argv = ['docker', 'start', '-a', '-i', warm]
        else:
            argv = ['docker', 'run', '--name', self.name, *args]
        self.proc = subprocess.Popen(
            self.command(argv),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=self.docker_env,
        )
        threading.Thread(target=self._collect, daemon=True).start()
        try:
            if self._read() != b"ready\n":
                raise Failure("infra", "invalid sandbox handshake")
            self.ready = time.monotonic()
            if pool.get():
                threading.Thread(target=pool.get()._replenish, args=pool.get().next_spec, daemon=False).start()
            # A cold daemon may need longer to start. Never credit that extra
            # time to the submitted program or change the normal I/O allowance.
            self.deadline = max(self.started + STARTUP_SECONDS, self.ready) + seconds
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

    def _remaining(self):
        if self.cancel and self.cancel.is_set():
            raise Failure("infra", "lease lost")
        remaining = self.deadline - time.monotonic()
        if remaining > 0:
            return remaining
        if self.ready is None:
            self.startup_expired = True
            raise Failure("infra", "sandbox startup deadline exceeded")
        # Builds have no independent guest timer. For run/talk, only the
        # trusted guest can attest to a program time violation.
        if self.mode == "build":
            raise Failure("timeout", "build deadline exceeded")
        raise Failure("infra", "sandbox response deadline exceeded")

    def _read(self):
        while True:
            try:
                data = self.lines.get(timeout=min(1, self._remaining()))
                # A queued frame must not revive a lost lease or a late startup.
                self._remaining()
                break
            except queue.Empty:
                continue
        if not data:
            # EOF before ready is already a launch failure. Let close() own the
            # only shutdown wait; the Docker client may still be running.
            rc = self.proc.poll() if self.ready is None else self.proc.wait(timeout=5)
            if rc is None:
                raise Failure("infra", "sandbox closed before ready")
            oom = self.ready is not None and rc == 137
            raise Failure("memory" if oom else "infra", "sandbox exit " + str(rc))
        return data

    def receive(self):
        result = json.loads(self._read())
        if not isinstance(result, dict):
            raise Failure("infra", "invalid sandbox response")
        if result.get("status", "ok") != "ok":
            raise Failure(result["status"], result.get("error", ""))
        return result

    def _force_exit(self, started):
        # A cancelled launch can race Docker's create/start. On that one specific
        # miss, allow the client to exit on EOF before retrying the exact name.
        # Share the original 15s command and 10s client budgets across attempts.
        command_budget = 15
        for attempt in (1, 2):
            result = subprocess.run(
                self.command(["docker", "kill", self.name]),
                capture_output=True,
                stdin=subprocess.DEVNULL,
                timeout=command_budget,
                check=False,
                env=self.docker_env,
            )
            killed = time.monotonic()
            missing = result.returncode and b"No such container" in result.stderr
            race = (
                self.ready is None
                and result.returncode
                and (missing or b"is not running" in result.stderr)
            )
            if attempt == 1 and race and killed - started < 15:
                command_budget = 15 - (killed - started)
                try:
                    self.proc.wait(timeout=2)
                    return killed, attempt
                except subprocess.TimeoutExpired:
                    continue
            rc = self.proc.wait(timeout=8 if attempt == 2 else 10)
            if rc and result.returncode and not (missing or race):
                self.proc.stdout.close()
                raise Failure("infra", "container cleanup failed")
            return killed, attempt

    def close(self):
        closing = time.monotonic()
        try:
            self.proc.stdin.close()
        except BrokenPipeError:
            pass
        # No handshake means no payload, including when renewal failed. Give the
        # supervisor a short chance to notice EOF before targeting this container.
        grace = STALLED_EXIT_SECONDS if self.ready is None else 5
        forced = None
        try:
            self.proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            forced = time.monotonic()
            killed, attempts = self._force_exit(forced)
        self.proc.stdout.close()
        trace = timings.get()
        if trace is not None:
            ready = self.ready if self.ready is not None else closing
            closed = time.monotonic()
            sample = dict(
                mode=self.mode,
                ready=self.ready is not None,
                startupMs=round((ready - self.started) * 1000),
                requestMs=round((closing - ready) * 1000),
                cleanupMs=round((closed - closing) * 1000),
            )
            if self.ready is None:
                sample["startupExpired"] = self.startup_expired
            if self.precreated:
                sample['precreated'] = True
            if forced is not None:
                sample.update(
                    killAttempts=attempts,
                    killMs=round((killed - forced) * 1000),
                    reapMs=round((closed - killed) * 1000),
                )
            trace.append(sample)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def run(image, request, memory=512, seconds=10):
    with Sandbox(image, request, memory, seconds) as box:
        return box.receive()
