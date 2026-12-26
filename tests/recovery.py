"""Lease expiry, concurrent claims, ACLs and real parameter trials on loopback."""

import json
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

from examples.extra import pack
from runner.__main__ import NoRedirect, images, work


def client(token, *, short_lease=False, recovering=False):
    def send(op, data=None, **kwargs):
        req = Request(
            "http://127.0.0.1:8791/api/" + op,
            json.dumps(data if data is not None else kwargs).encode(),
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                **({"X-Forge-Lease": "short"} if short_lease and op == "claim" else {}),
                **({"X-Forge-Link": "recovering"} if recovering and op == "claim" else {}),
            },
        )
        with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=30) as r:
            return json.load(r)

    return send


def denied(status, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except HTTPError as err:
        assert err.code == status, err.code
    else:
        raise AssertionError("unexpected authorization")


def exercise(cleanup):
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="恢复验证 · " + secrets.token_hex(3), language="python")["id"]
    users = []

    def grant(role):
        user = admin(
            "access", project=project, name=role + str(len(users)), role=role, trusted=True
        )
        users.append(user["id"])
        cleanup.callback(admin, "revoke", id=user["id"])
        return client(user["token"])

    a, b = grant("runner"), grant("runner")
    alice, bob = grant("agent"), grant("agent")
    p = pack[0](secrets.randbits(32))
    p["cases"].insert(3, dict(p["cases"][2], group="second"))
    draft = admin("draft", project=project, problem=p)
    denied(403, alice, "publish", id=draft["id"], rev=draft["rev"])
    version = admin("publish", id=draft["id"], rev=draft["rev"])
    public = alice("problem", id=version["id"])
    assert not public.get("checker") and all(
        c["tier"] in ("dev", "sample") for c in public["cases"]
    )
    arena = admin("arena", version=version["id"], title="恢复控制")["id"]
    j = alice("submit", arena=arena, **pack[2])
    jid = j["id"]
    denied(403, bob, "source", id=jid)

    def race(node):
        try:
            return node("claim", environment="local-test", profiles=["standard"])
        except HTTPError as err:
            if err.code == 409:
                return None
            raise

    with ThreadPoolExecutor(2) as pool:
        claims = list(pool.map(race, [a, b]))
    assert any(claims)
    assert len({c["index"] for c in claims if c}) == sum(bool(c) for c in claims)
    alice("cancel", id=jid)
    for call, claim in zip([a, b], claims):
        if claim:
            denied(409, call, "heartbeat", **{k: claim[k] for k in ["job", "index", "token"]})
    job = alice("submit", arena=arena, **pack[2])
    lease = race(a)
    assert lease["job"] == job["id"]
    print("race, cancellation and privacy passed; simulating lost node", flush=True)
    profiles = images()
    cache = {}
    assert work(b, profiles, cache)
    progress = alice("job", id=job["id"])
    assert progress["completed"] == 1 and not progress.get("details")
    # Wait for the real production lease, without mutating storage or backdating it.
    deadline = time.monotonic() + 130
    while not work(b, profiles, cache):
        assert time.monotonic() < deadline
        time.sleep(15)
    denied(409, a, "heartbeat", **{k: lease[k] for k in ["job", "index", "token"]})
    final = alice("job", id=job["id"])
    assert final["state"] == "done" and final["completed"] == 2
    print("real lease expired; second node reused completed case", flush=True)
    t = admin(
        "research",
        arena=arena,
        base=job["id"],
        strategy="bayes",
        weights={"ms": 0.01, "score": 0.99},
        space={"limit": [1, 20]},
        limit=2,
        minutes=10,
    )
    admin("pause", id=t["id"])
    denied(409, admin, "tick", id=t["id"])
    admin("resume", id=t["id"])
    for _ in range(2):
        turn = admin("tick", id=t["id"])
        assert turn["state"] == "submitted"
        assert work(a, profiles, cache) and work(b, profiles, cache)
        assert admin("job", id=turn["job"])["state"] == "done"
    assert admin("tick", id=t["id"])["reason"] == "limit"
    saved = admin("workspace", project=project)["tasks"][-1]
    assert saved["analysis"]["pareto"] and len(saved["history"]) == 2
    assert set(saved["history"][0]["scores"]) == {"score", "ms"}
    t = admin(
        "research",
        arena=arena,
        base=job["id"],
        strategy="agent",
        agents=[{"id": users[3], "strategy": "independent", "model": "offline-test"}],
        tokens=4096,
        micros=10,
        limit=2,
        minutes=10,
    )
    turn = admin("tick", id=t["id"])
    assert not turn["references"] and turn["state"] == "generate"
    denied(
        409,
        admin,
        "proposal",
        id=t["id"],
        token=turn["token"],
        tokens=4097,
        micros=1,
        files=pack[2]["files"],
        note="reject",
    )
    admin("stop", id=t["id"])
    t = admin(
        "research",
        arena=arena,
        base=job["id"],
        strategy="agent",
        agents=[{"id": uid, "strategy": "independent", "model": "fixture"} for uid in users[2:]],
        callTokens=512,
        callMicros=4,
        tokens=1024,
        micros=8,
        limit=2,
        minutes=10,
    )
    for uid in users[2:]:
        turn = admin("tick", id=t["id"])
        assert turn["profile"]["id"] == uid
        assert bool(turn["references"]) == (uid == users[2])
        assert admin("tick", id=t["id"])["state"] == "inflight"
        proposal = dict(
            id=t["id"],
            token=turn["token"],
            files=pack[2]["files"],
            note="fixture",
            tokens=500,
            micros=3,
        )
        sent = admin("proposal", **proposal)
        denied(409, admin, "proposal", **proposal)
        assert work(a, profiles, cache) and work(b, profiles, cache)
        assert admin("job", id=sent["job"])["owner"] == uid
    assert admin("tick", id=t["id"])["reason"] == "limit"
    print("two local agent protocol fixtures passed (no model calls)", flush=True)
    cleanup.close()
    denied(401, bob, "me")
    print("Bayesian trials, pause, resume, budget guard and revocation passed")


if __name__ == "__main__":
    with ExitStack() as cleanup:
        exercise(cleanup)
