"""Exercise one private synthetic F002 project across a managed Forge update.

Use --action seed --image sha256:... exactly once, then --action verify --project
UUID --proof HEX against the new --sha at the same --origin. Supply the dedicated
admin bearer via private stdin, not arguments or environment. For read-only verify,
--session takes a temporary Forge session instead. Never replay a seed
after an ambiguous failure; reconcile the project in the admin workspace first.
Only a confirmed cancelled official run can use --action retry --project UUID
--image sha256:...; it reuses the original private arena and preserves history.
"""

import argparse
import contextlib
import io
import json
import os
import re
import secrets
import sys
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

from runner.__main__ import NoRedirect, work
from tests.crosshost import probe
from tests.managed_project import (
    CASES,
    HEX,
    ID,
    PROBLEM,
    SOURCE,
    Failure,
    check,
    digest,
    identifier,
    inspect_project,
    result,
    snapshot,
)

ORIGIN = r"https://prod-forge\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev"
READS = {
    "health",
    "me",
    "projects",
    "workspace",
    "edit",
    "readshard",
    "problem",
    "job",
    "source",
    "board",
    "export",
    "audit",
}
SETUP = {
    "project",
    "shard",
    "draft",
    "publish",
    "arena",
}
EXECUTE = {
    "access",
    "revoke",
    "submit",
    "final",
    "archive",
    "cancel",
}


def unique(pairs):
    data = dict(pairs)
    check(len(pairs) == len(data), "duplicate field")
    return data


def client(origin, key=None, allowed=READS, *, session=False):
    check(re.fullmatch(ORIGIN, origin), "origin")
    if session:
        check(allowed <= READS and re.fullmatch(HEX, key or ""), "session")
    elif key is not None:
        check(re.fullmatch(r"[!-~]{32,256}", key), "credential")
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def call(op, data=None, *, deny=None, **kwargs):
        check(op in allowed, "operation")
        headers = {"Content-Type": "application/json", "User-Agent": "Forge-Managed/0.1"}
        if session and op != "health":
            headers["Cookie"] = "forge=" + key
        elif key is not None and op != "health":
            headers["Authorization"] = "Bearer " + key
        path = "/health" if op == "health" else "/api/" + op
        body = (
            None
            if op == "health"
            else json.dumps(data if data is not None else kwargs, allow_nan=False).encode()
        )
        req = Request(origin + path, body, headers=headers)
        try:
            for attempt in range(2):
                try:
                    with opener.open(req, timeout=30) as r:
                        check(deny is None and r.status == 200 and r.url == req.full_url, op)
                        raw = r.read(262145)
                        check(len(raw) <= 262144, op + " size")
                        check(r.headers.get_content_type() == "application/json", op + " type")
                        return json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
                except HTTPError:
                    raise
                except (URLError, ConnectionError, TimeoutError) as error:
                    reason = error.reason if isinstance(error, URLError) else error
                    if op not in READS:
                        raise Failure(op) from None
                    if attempt or not isinstance(reason, (ConnectionError, TimeoutError)):
                        raise Failure(f"{op} transport {type(reason).__name__}") from None
        except HTTPError as e:
            with e:
                if (
                    deny == e.code
                    and e.url == req.full_url
                    and e.headers.get_content_type() == "application/json"
                ):
                    check(isinstance(json.loads(e.read(4096)).get("error"), str), op)
                    return None
                raise Failure(f"{op} HTTP {e.code}") from None
        except Failure:
            raise
        except Exception as error:
            if op in READS:
                raise Failure(f"{op} response {type(error).__name__}") from None
            raise Failure(op) from None

    return call


def health(guest, sha):
    r = guest("health")
    check(
        r["service"] == "forge"
        and r["revision"] == sha
        and r["schema"] == 1
        and r["ready"] is True,
        "health",
    )
    check(guest("me")["role"] == "guest", "guest")


def judge(node, image, job, stage, index):
    expected = CASES[2 if stage == "official" else index + 3]

    def guarded(op, data):
        if op == "claim":
            check(not data["dependencies"], "dependencies")
        task = node(op, data)
        if op == "claim":
            check(
                task
                and task["job"] == job
                and task["stage"] == stage
                and type(task["index"]) is int
                and task["index"] == index
                and re.fullmatch(HEX, task["token"])
                and "resume" not in task
                and digest(task["problem"]) == digest(PROBLEM)
                and digest(task["test"]) == digest(expected)
                and task["source"] == SOURCE
                and task["sourceHash"] == digest(SOURCE, ordered=True),
                "claim",
            )
        elif op == "result":
            state = "running" if stage == "final" and index == 0 else "done"
            check(task.get("state") == state, "result")
        return task

    with contextlib.redirect_stdout(io.StringIO()):
        check(work(guarded, {"standard": image}, {}), "work")


def issue(admin, project, name):
    try:
        grant = admin(
            "access",
            project=project,
            name=name,
            role="runner",
            trusted=True,
            languages=["python"],
            types=["optimization"],
            profiles=["standard"],
        )
        check(
            grant["name"] == name
            and grant["role"] == "runner"
            and grant["scope"] == project
            and identifier(grant["id"])
            and re.fullmatch(HEX, grant["token"]),
            "access",
        )
        return grant
    except BaseException:
        # A lost reply may still mean that the grant was committed. Never reissue it.
        people = admin("workspace", project=project)["people"]
        matches = [
            p
            for p in people
            if p["name"] == name and p["role"] == "runner" and p["scope"] == project
        ]
        if len(matches) == 1 and not matches[0].get("revoked"):
            check(admin("revoke", id=identifier(matches[0]["id"]))["revoked"] is True, "revoke")
        raise


def seed(admin, project):
    ids = [
        identifier(admin("shard", project=project, cases=block)["id"])
        for block in (CASES[:2], CASES[2:])
    ]
    draft = admin("draft", project=project, problem=dict(**PROBLEM, shards=ids))
    version = admin("publish", id=identifier(draft["id"]), rev=draft["rev"])
    check(version["hash"] == draft["hash"] and version["public"] is False, "publish")
    return identifier(
        admin("arena", version=identifier(version["id"]), title="F002", sharing="private")["id"]
    )


def execute(admin, origin, project, image, arena, previous=None):
    node = None
    job = None
    grant = issue(admin, project, "F002-" + secrets.token_hex(6))
    try:
        runner = identifier(grant["id"])
        node = client(origin, grant["token"], {"claim", "heartbeat", "result", "me"})
        if previous is not None:
            # Do not race a parallel retry. Our grant must be the only change.
            current = admin("workspace", project=project)
            issued = {k: v for k, v in grant.items() if k != "token"}
            check(
                current == {**previous, "people": [*previous["people"], issued]}, "project changed"
            )
        for stage in ("official", "final"):
            if stage == "official":
                row = admin("submit", arena=arena, stage=stage, **SOURCE)
            else:
                row = admin("final", id=job)
            job = identifier(row["id"])
            for index in range(1 if stage == "official" else 2):
                judge(node, image, job, stage, index)
            result(admin, job, runner, stage)
        admin("archive", id=job)
    except BaseException:
        # Never cancel another operator's work after a lost reply or concurrent retry.
        for row in admin("workspace", project=project)["jobs"]:
            if (
                row["id"] == job
                and row["arena"] == arena
                and row["owner"] == "admin"
                and row["state"] in ("queued", "running")
            ):
                admin("cancel", id=identifier(row["id"]))
        raise
    finally:
        check(admin("revoke", id=identifier(grant["id"]))["revoked"] is True, "revoke")
        if node:
            node("me", deny=401)


def run(args):
    guest = client(args.origin)
    health(guest, args.sha)
    write = args.action in ("seed", "retry")
    if args.action != "verify":
        endpoint = probe("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
        check(
            re.fullmatch(r"npipe:////\./pipe/[\w.-]+|unix:///(?!/)[\w./-]+", endpoint)
            and (os.environ.get("DOCKER_HOST") or endpoint) == endpoint,
            "docker endpoint",
        )
        check(probe("image", "inspect", "--format", "{{.Id}}", args.image) == args.image, "image")
    check(not sys.stdin.isatty(), "private stdin required")
    key = sys.stdin.readline(260).rstrip("\r\n")
    allowed = READS | EXECUTE if write else READS
    admin = client(
        args.origin,
        key,
        allowed | SETUP if args.action == "seed" else allowed,
        session=args.session,
    )
    actor = admin("me")
    check(actor["role"] == actor["id"] == "admin", "admin")
    if args.action == "preflight":
        projects = admin("projects")
        check(isinstance(projects, list), "projects")
        existing = sum(
            bool(re.fullmatch(r"F002-managed-[a-f0-9]{12}", p["name"])) for p in projects
        )
        print(json.dumps(dict(ready=True, existing=existing)))
        return
    if args.action == "seed":
        project = identifier(
            admin(
                "project",
                name="F002-managed-" + secrets.token_hex(6),
                language="python",
                public=False,
            )["id"]
        )
        print("managed project=" + project, file=sys.stderr, flush=True)
        execute(admin, args.origin, project, args.image, seed(admin, project))
    else:
        project = args.project
        if args.action == "retry":
            ws, *_ = inspect_project(admin, guest, project, retry=True)
            execute(admin, args.origin, project, args.image, ws["arenas"][0]["id"], ws)
    proof = snapshot(admin, guest, args.origin, project)
    health(guest, args.sha)
    check(admin("me")["role"] == "admin", "admin")
    check(write or proof == args.proof, "proof mismatch")
    print(json.dumps(dict(project=project, proof=proof)))


def parse(argv=None):
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    p.add_argument("--origin", required=True)
    p.add_argument("--sha", required=True)
    p.add_argument("--action", required=True, choices=("preflight", "seed", "retry", "verify"))
    p.add_argument("--project")
    p.add_argument("--proof")
    p.add_argument("--image")
    p.add_argument(
        "--session", action="store_true", help="read-only verify with a session on stdin"
    )
    args = p.parse_args(argv)
    if args.session and args.action != "verify":
        p.error("--session requires verify")
    if not re.fullmatch(ORIGIN, args.origin) or not re.fullmatch(r"[a-f0-9]{40}", args.sha):
        p.error("expected managed origin and full commit SHA")
    if args.action != "verify":
        if args.proof is not None or not re.fullmatch("sha256:" + HEX, args.image or ""):
            p.error(
                "preflight, seed and retry require --image sha256:<64 lowercase hex> and no proof"
            )
        if args.action == "retry":
            if not re.fullmatch(ID, args.project or ""):
                p.error("retry requires --project UUID")
        elif args.project is not None:
            p.error("preflight and seed do not accept --project")
    elif (
        args.image is not None
        or not re.fullmatch(ID, args.project or "")
        or not re.fullmatch(HEX, args.proof or "")
    ):
        p.error("verify requires --project UUID and --proof <64 lowercase hex>")
    return args


if __name__ == "__main__":
    try:
        run(parse())
    except Failure as error:
        raise SystemExit("managed failure: " + str(error)) from None
    except (Exception, KeyboardInterrupt) as error:
        import traceback

        lines = [
            str(f.lineno)
            for f in traceback.extract_tb(error.__traceback__)
            if f.filename == __file__
        ]
        raise SystemExit(
            f"managed failure: {type(error).__name__} at managed:{'/'.join(lines)}; "
            "check project and grants before any further action"
        ) from None
