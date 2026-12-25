"""In-memory Worker contract test. Never send requests or invoke Docker."""

import contextlib
import io
import json
import subprocess
import unittest
from http.client import HTTPMessage
from unittest.mock import patch

from tests import managed as m

ORIGIN = "https://forge.offline.invalid"
IMAGE = "sha256:" + "b" * 64
SHA = "c" * 40
BASE = ["--origin", ORIGIN, "--sha", SHA]
SEED = ["--action", "seed", "--image", IMAGE]
WORKER = """
import { setup } from './tests/database.js';
import worker from './server/index.js';
import { createInterface } from 'node:readline';
globalThis.fetch = () => { throw new Error('offline'); };
const {env, sqlite} = setup({after(){}});
const prepare = env.DB.prepare;
env.DB.prepare = sql => {
  const stmt = prepare(sql);
  return {...stmt, all: () => ({success:true, ...stmt.bind().all()})};
};
const store = new Map();
env.FORGE_ADMIN_KEY = 'a'.repeat(64);
env.STORE = {
  head: k => store.has(k),
  get: k => store.has(k) ? {text: () => store.get(k)} : null,
  put: (k,v) => store.set(k,v),
};
for await (const line of createInterface({input:process.stdin})) {
  const [url, headers, body, revision] = JSON.parse(line);
  env.FORGE_REVISION = revision;
  const req = new Request(url, {method:body ? 'POST':'GET',headers,body:body || undefined});
  const response = await worker.fetch(req, env);
  console.log(JSON.stringify([response.status, await response.json()]));
}
sqlite.close();
"""


class ManagedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.node = subprocess.Popen(
            ["node", "--no-warnings", "--input-type=module", "-e", WORKER],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        cls.addClassCleanup(cls.close)

    def setUp(self):
        self.enterContext(patch.object(m, "ORIGIN", r"https://forge\.offline\.invalid"))
        self.ops = []
        self.sha = SHA
        self.corrupt = None
        self.mutate = None
        self.docker_env = {}
        self.enterContext(patch.object(m, "os", environ=self.docker_env))
        self.enterContext(patch.object(m, "build_opener", return_value=self))
        self.enterContext(
            patch.object(
                m,
                "probe",
                side_effect=lambda cmd, *args: "unix:///local" if cmd == "context" else IMAGE,
            )
        )
        self.enterContext(
            patch(
                "runner.__main__.inventory",
                return_value={
                    "environment": "f" * 64,
                    "profiles": ["standard"],
                    "dependencies": {},
                    "segmented": True,
                },
            )
        )
        self.evaluate = self.enterContext(
            patch(
                "runner.__main__.evaluate",
                return_value={
                    "status": "ok",
                    "score": 100,
                    "ms": 2,
                    "cpu": 1,
                    "memory": 50,
                    "p95": 2,
                    "p99": 2,
                    "metrics": {"jitter": 0},
                },
            )
        )

    @classmethod
    def close(cls):
        cls.node.stdin.close()
        try:
            cls.node.wait(timeout=5)
        finally:
            if cls.node.poll() is None:
                cls.node.kill()
                cls.node.wait()
            cls.node.stdout.close()

    def open(self, req, timeout):
        self.assertEqual(req.get_header("User-agent"), "Forge-Managed/0.1")
        op = req.full_url.rsplit("/", 1)[1]
        data = [
            req.full_url,
            dict(req.header_items()),
            req.data.decode() if req.data else None,
            self.sha,
        ]
        self.node.stdin.write(json.dumps(data).encode() + b"\n")
        self.node.stdin.flush()
        status, result = json.loads(self.node.stdout.readline())
        self.ops.append((op, status))
        if op == "project" and status == 200:
            self.project = result["id"]
        if self.mutate and status == 200 and self.mutate[0] == op:
            self.mutate[1](result)
        if op == self.corrupt == "claim":
            result["problem"]["checker"] = "other"
        if op == self.corrupt == "access":
            raise TimeoutError("not safe to print")
        response = io.BytesIO(json.dumps(result).encode())
        response.status = status
        response.headers = HTTPMessage()
        response.headers["Content-Type"] = "application/json"
        response.url = req.full_url
        if status >= 400:
            raise m.HTTPError(req.full_url, status, "error", response.headers, response)
        return response

    def invoke(self, options):
        out, err = io.StringIO(), io.StringIO()
        with (
            patch("sys.stdin", io.StringIO("a" * 64 + "\n")),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                m.run(m.parse(options))
            finally:
                self.assertNotIn("a" * 64, out.getvalue() + err.getvalue())
        return json.loads(out.getvalue())

    def test_preflight_is_read_only(self):
        receipt = self.invoke(BASE + ["--action", "preflight", "--image", IMAGE])
        self.assertIs(receipt["ready"], True)
        self.assertIsInstance(receipt["existing"], int)
        self.assertTrue(all(op in m.READS for op, status in self.ops))
        self.evaluate.assert_not_called()

    def test_verification_never_uses_cookies_or_forwards_credentials_on_health(self):
        with self.assertRaisesRegex(m.Failure, "credential"):
            m.client(ORIGIN, "b" * 64 + "\r\n")
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            m.parse(BASE + SEED + ["--session"])
        seen = []

        def respond(req, timeout):
            seen.append((req.get_header("Cookie"), req.get_header("Authorization")))
            response = io.BytesIO(b"{}")
            response.status, response.url, response.headers = 200, req.full_url, HTTPMessage()
            response.headers["Content-Type"] = "application/json"
            return response

        with patch.object(self, "open", side_effect=respond):
            call = m.client(ORIGIN, "b" * 64)
            call("health")
            call("me")
            with self.assertRaisesRegex(m.Failure, "operation"):
                call("project")
        self.assertEqual(seen, [(None, None), (None, "Bearer " + "b" * 64)])

    def test_only_transient_reads_retry_once(self):
        with patch.object(self, "open", side_effect=TimeoutError("private")) as send:
            with self.assertRaisesRegex(m.Failure, "^health transport TimeoutError$"):
                m.client(ORIGIN)("health")
            self.assertEqual(send.call_count, 2)
            with self.assertRaisesRegex(m.Failure, "^submit$"):
                m.client(ORIGIN, "a" * 64, m.EXECUTE)("submit")
            self.assertEqual(send.call_count, 3)

    def test_upgrade(self):
        receipt = self.invoke(BASE + SEED)
        self.assertEqual(set(receipt), {"project", "proof"})
        self.assertEqual(self.evaluate.call_count, 3)
        self.assertIn(("me", 401), self.ops)
        self.assertEqual(self.ops.count(("result", 200)), 3)
        self.ops.clear()
        baseline = BASE + ["--action", "baseline", "--project", receipt["project"]]
        with patch.object(m, "probe", side_effect=AssertionError("Docker not allowed")):
            self.assertEqual(self.invoke(baseline), receipt)
        for extra in (["--proof", receipt["proof"]], ["--image", IMAGE]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                m.parse(baseline + extra)
        self.sha = "d" * 40
        args = [
            "--origin",
            ORIGIN,
            "--sha",
            self.sha,
            "--action",
            "verify",
            "--project",
            receipt["project"],
            "--proof",
        ]
        self.assertEqual(self.invoke(args + [receipt["proof"]]), receipt)
        with self.assertRaisesRegex(m.Failure, "proof mismatch"):
            self.invoke(args + ["0" * 64])
        self.assertTrue(all(op in m.READS for op, status in self.ops))
        self.assertEqual(self.evaluate.call_count, 3)

    def test_wrong_revision_no_writes(self):
        self.sha = "e" * 40
        with self.assertRaisesRegex(m.Failure, "health"):
            self.invoke(BASE + SEED)
        self.assertEqual(self.ops, [("health", 200)])

    def cancelled(self):
        self.evaluate.side_effect = TimeoutError("synthetic Docker timeout")
        with self.assertRaises(TimeoutError):
            self.invoke(BASE + SEED)
        self.assertEqual(self.ops[-3:], [("cancel", 200), ("revoke", 200), ("me", 401)])
        self.ops.clear()
        self.evaluate.reset_mock(side_effect=True)
        return BASE + ["--action", "retry", "--image", IMAGE, "--project", self.project]

    def test_retry_same_project_then_read_only_verify(self):
        retry = self.cancelled()
        receipt = self.invoke(retry)
        self.assertEqual(receipt["project"], self.project)
        self.assertEqual(
            [op for op, _ in self.ops if op in m.EXECUTE | m.SETUP],
            ["access", "submit", "final", "archive", "revoke"],
        )
        self.assertEqual(self.evaluate.call_count, 3)
        self.assertIn(("me", 401), self.ops)
        self.ops.clear()
        with self.assertRaises(m.Failure):
            self.invoke(retry)
        self.sha = "d" * 40
        verify = [
            "--origin",
            ORIGIN,
            "--sha",
            self.sha,
            "--action",
            "verify",
            "--project",
            self.project,
            "--proof",
            receipt["proof"],
        ]
        self.assertEqual(self.invoke(verify), receipt)
        self.mutate = ("workspace", lambda ws: ws["jobs"][0].update(created=42))
        with self.assertRaises(m.Failure):
            self.invoke(verify)
        self.assertTrue(all(op in m.READS for op, _ in self.ops))

    def test_retry_requires_exclusively_cancelled_history(self):
        retry = self.cancelled()
        for op, change in (
            ("workspace", lambda ws: ws["jobs"].clear()),
            ("workspace", lambda ws: ws["jobs"][0].update(state="running")),
            ("workspace", lambda ws: ws["jobs"][0].update(state="unknown")),
            ("workspace", lambda ws: ws["jobs"][0].update(stage="final")),
            ("workspace", lambda ws: ws["jobs"][0].update(owner="other")),
            ("workspace", lambda ws: ws["jobs"][0].update(completed=1)),
            ("workspace", lambda ws: ws["jobs"][0].update(arena="other")),
            ("workspace", lambda ws: ws["jobs"][0].update(version="other")),
            ("workspace", lambda ws: ws["people"][0].update(revoked=False)),
            ("workspace", lambda ws: ws["packages"].append({})),
            ("workspace", lambda ws: ws["project"].update(public=True)),
            ("edit", lambda doc: doc["problem"].update(checker="other")),
            ("readshard", lambda shard: shard["cases"].clear()),
            ("problem", lambda doc: doc.update(code="other")),
            ("source", lambda src: src["files"].clear()),
            ("job", lambda row: row["details"].append({})),
            ("audit", lambda audit: audit["events"].pop()),
            ("audit", lambda audit: audit.update(next=1)),
            ("board", lambda board: board["rows"].append({})),
        ):
            self.mutate = (op, change)
            with (
                self.subTest(op=op, line=change.__code__.co_firstlineno),
                self.assertRaises(m.Failure),
            ):
                self.invoke(retry)
            self.assertTrue(all(op in m.READS for op, _ in self.ops))
        self.evaluate.assert_not_called()

    def test_parallel_retry_fails_before_submission(self):
        retry = self.cancelled()

        def concurrent(ws):
            if len(ws["people"]) > 1:
                ws["jobs"][0].update(state="queued")

        self.mutate = ("workspace", concurrent)
        with self.assertRaisesRegex(m.Failure, "project changed"):
            self.invoke(retry)
        self.assertEqual(
            [op for op, _ in self.ops if op in m.EXECUTE | m.SETUP], ["access", "revoke"]
        )
        self.assertEqual(self.ops[-1], ("me", 401))
        self.evaluate.assert_not_called()

    def test_remote_docker_refused(self):
        self.docker_env["DOCKER_HOST"] = "tcp://remote:2376"
        with self.assertRaisesRegex(m.Failure, "docker endpoint"):
            self.invoke(BASE + SEED)
        self.assertEqual(self.ops, [("health", 200), ("me", 200)])
        self.evaluate.assert_not_called()

    def test_unexpected_checker_not_executed(self):
        self.corrupt = "claim"
        with self.assertRaisesRegex(m.Failure, "claim"):
            self.invoke(BASE + SEED)
        self.evaluate.assert_not_called()
        self.assertIn(("cancel", 200), self.ops)
        self.assertEqual(self.ops[-2:], [("revoke", 200), ("me", 401)])

    def test_lost_grant_revoked_once(self):
        self.corrupt = "access"
        with self.assertRaisesRegex(m.Failure, "^access$"):
            self.invoke(BASE + SEED)
        self.assertEqual(self.ops.count(("access", 200)), 1)
        self.assertEqual(self.ops[-1], ("revoke", 200))
        self.evaluate.assert_not_called()


class ArgumentsTests(unittest.TestCase):
    def test_production_origin(self):
        site = "https://forge.aiaimimi.com"
        self.assertEqual(m.parse(["--origin", site] + BASE[2:] + SEED).origin, site)

    def test_invalid_options(self):
        for bad in (
            BASE + ["--action", "seed"],
            BASE + ["--action", "verify"],
            BASE + ["--action", "retry", "--image", IMAGE],
            BASE + ["--action", "retry", "--image", IMAGE, "--project", "invalid"],
            BASE
            + [
                "--action",
                "retry",
                "--image",
                IMAGE,
                "--project",
                "00000000-0000-4000-8000-000000000001",
                "--proof",
                "0" * 64,
            ],
            BASE + SEED + ["--proof", "1" * 64],
            BASE + SEED + ["--image", "latest"],
            BASE + SEED + ["--sha", SHA[:7]],
            *(
                BASE + SEED + ["--origin", origin]
                for origin in (
                    "http://prod-forge.offline.workers.dev",
                    "https://prod-forge.other.workers.dev",
                    "https://forge.aiaimimi.com.evil.example",
                    "https://forge.aiaimimi.com@evil.example",
                    "https://forge.aiaimimi.com/",
                    ORIGIN + "/",
                    ORIGIN + "@evil.workers.dev",
                    "https://prod-forge.bad.offline.workers.dev",
                    "https://prod-forge.workers.dev",
                )
            ),
        ):
            with (
                self.subTest(options=bad),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                m.parse(["--origin", "https://forge.aiaimimi.com"] + bad[2:])

    def test_no_proxy_redirect_or_admin_write_in_verify(self):
        with patch.object(m, "build_opener") as opener:
            call = m.client("https://forge.aiaimimi.com", "a" * 64)
            proxy, redirect = opener.call_args.args
            self.assertEqual(proxy.proxies, {})
            self.assertIsNone(redirect.redirect_request())
            with self.assertRaisesRegex(m.Failure, "operation"):
                call("access")
            opener.return_value.open.assert_not_called()
