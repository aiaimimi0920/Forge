"""Multiple local Docker workers race to finish the same real job."""

import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError

from runner.__main__ import images, work
from tests.recovery import client, denied


def exercise(cleanup):
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="并发评测 · " + secrets.token_hex(3), language="python")["id"]

    def grant(role):
        row = admin("access", project=project, name=role, role=role, trusted=True)
        cleanup.callback(admin, "revoke", id=row["id"])
        return row

    agents = [grant("runner") for _ in range(4)]
    old = grant("member")
    token = admin("rotate", id=old["id"], rev=old["rev"])["token"]
    denied(401, client(old["token"]), "me")
    member = client(token)
    denied(403, member, "audit", project=project)
    n = 24
    p = dict(
        code="Race",
        title="并发校验",
        statement="Square an integer.",
        type="standard",
        cases=[dict(tier="official", input=str(i), expected=str(i * i)) for i in range(n)],
    )
    d = admin("draft", project=project, problem=p)
    v = admin("publish", id=d["id"], rev=d["rev"])
    a = admin("arena", version=v["id"], title="并发")
    job = member(
        "submit", arena=a["id"], language="python", files={"main.py": "print(int(input())**2)"}
    )["id"]
    profiles = images()
    deadline = time.monotonic() + 150

    def drive(row):
        worker = client(row["token"])
        cache = {}
        indexes = []

        def invoke(op, data):
            try:
                r = worker(op, data)
            except HTTPError as err:
                if err.code == 409 and op == "claim":
                    return None
                raise
            if op == "result":
                indexes.append(data["index"])
            return r

        while time.monotonic() < deadline:
            if not work(invoke, profiles, cache):
                if member("job", id=job)["state"] not in ["queued", "running"]:
                    return indexes
                time.sleep(0.25)
        raise TimeoutError("parallel judging did not finish")

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(drive, agents))
    assert sorted(i for ids in results for i in ids) == list(range(n)) and all(results)
    details = []
    offset = 0
    while offset is not None:
        j = admin("job", id=job, offset=offset, limit=5)
        assert j["state"] == "done" and j["scores"]["score"] == 1
        details.extend(r["index"] for r in j["details"])
        offset = j["next"]
    assert details == list(range(n))
    audit = admin("audit", project=project, limit=100)
    assert len([e for e in audit["events"] if e["operation"] == "result"]) == n
    assert "details" not in member("job", id=job)
    print(
        "completed by worker:",
        [len(ids) for ids in results],
        "; no duplicate cases; paged details and committed audit passed",
    )


if __name__ == "__main__":
    with ExitStack() as stack:
        exercise(stack)
