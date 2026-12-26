"""Multiple local Docker workers race to finish the same real job."""

import argparse
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

from runner.__main__ import images, work
from runner.calibration import inventory
from tests.recovery import client, denied


def takeover(admin, job, agents, profiles):
    final = admin("final", id=job)["id"]
    lost, peer = [client(a["token"], short_lease=True) for a in agents[:2]]
    task = lost("claim", inventory(profiles))
    start = time.monotonic()
    assert task["job"] == final and task["leaseSeconds"] == 45
    cache = {}
    for _ in range(3):
        assert work(peer, profiles, cache)
    assert admin("job", id=final)["completed"] == 3
    assert not work(peer, profiles, cache)
    print("final 3/4; waiting for the real short lease to expire", flush=True)
    while not work(peer, profiles, cache):
        if time.monotonic() - start >= 60:
            raise TimeoutError("short lease takeover did not finish")
        time.sleep(1)
    elapsed = time.monotonic() - start
    done = admin("job", id=final)
    assert done["state"] == "done" and done["completed"] == 4 and done["scores"]["score"] == 1
    assert sorted(d.get("retries", 0) for d in done["details"]) == [0, 0, 0, 1]
    assert {d["runner"] for d in done["details"]} == {agents[1]["id"]}
    denied(409, lost, "heartbeat", **{k: task[k] for k in ("job", "index", "token")})
    print(f"final 4/4 in {elapsed:.1f}s; one reassignment, stale heartbeat rejected")


def exercise(cleanup, test_takeover=False):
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
    if test_takeover:
        for i, tier in enumerate(["final", "final", "general", "general"], start=n):
            p["cases"].append(dict(tier=tier, input=str(i), expected=str(i * i)))
    d = admin("draft", project=project, problem=p)
    v = admin("publish", id=d["id"], rev=d["rev"])
    a = admin("arena", version=v["id"], title="并发")
    job = member(
        "submit", arena=a["id"], language="python", files={"main.py": "print(int(input())**2)"}
    )["id"]
    profiles = images()
    deadline = time.monotonic() + 150

    def drive(row):
        fast = row in agents[:2]
        worker = client(row["token"], short_lease=fast)
        cache = {}
        indexes = []

        def invoke(op, data):
            r = worker(op, data)
            if op == "claim" and r:
                assert r.get("leaseSeconds", 90) == (45 if fast else 90)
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
    nodes = admin("workspace", project=project, includeRunners=True)["runners"]
    assert len(nodes) == 4 and all(not node["busy"] for node in nodes)
    for agent, ids in zip(agents, results):
        stats = next(node["recent"] for node in nodes if node["id"] == agent["id"])
        assert stats["passed"] == stats["completed"] == len(ids)
        assert stats["retries"] == 0 and stats["averageMs"] > 0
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
    if test_takeover:
        takeover(admin, job, agents, profiles)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--takeover", action="store_true", help="also simulate a lost LAN runner")
    args = parser.parse_args()
    with ExitStack() as stack:
        exercise(stack, args.takeover)
