"""Real Docker segments, R2 sharding, expired leases and season rollover on loopback."""

import json
import os
import secrets
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path

from runner.__main__ import images, work
from tests.recovery import client, denied

SOURCE = """import json
x=json.loads(input())
if x['step']==0:
    assert x['state'] is None
    print(json.dumps({'checkpoint':str(int(x['input'])+1)}))
else:
    assert x['step']==1 and x['state']=='42'
    print(json.dumps({'output':x['state']}))"""


def exercise(cleanup):
    token = Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0]
    admin = client(token)
    proj = admin("project", name="赛季与恢复 · " + secrets.token_hex(3), language="python")["id"]

    def grant(role):
        g = admin("access", project=proj, name=role, role=role, trusted=True)
        cleanup.callback(admin, "revoke", id=g["id"])
        return client(g["token"])

    alice, bob, a, b = map(grant, ["agent", "agent", "runner", "runner"])
    cases = [dict(tier="dev", input=str(i) + " " * 899999, expected=str(i + 1)) for i in range(10)]
    cases.append(dict(tier="official", input="41", expected="42"))
    p = dict(
        title="分段递增", code="Step", statement="increment", steps=2, type="standard", cases=cases
    )
    cmd = subprocess.run(
        ["node", "tools/forge.js", "draft", "-"],
        check=False,
        input=json.dumps(dict(project=proj, problem=p)).encode(),
        capture_output=True,
        env={**os.environ, "FORGE_URL": "http://127.0.0.1:8791", "FORGE_KEY": token},
        timeout=60,
    )
    assert cmd.returncode == 0, cmd.stderr.decode()
    d = json.loads(cmd.stdout)
    edited = admin("edit", id=d["id"])["problem"]
    assert len(edited["shards"]) > 1 and "cases" not in edited
    assert admin("readshard", id=edited["shards"][-1])["cases"][-1]["tier"] == "official"
    denied(403, alice, "readshard", id=edited["shards"][-1])
    denied(403, alice, "shard", project=proj, cases=cases[-1:])
    denied(403, grant("author"), "draft", project=proj, problem=edited)
    v = admin("publish", id=d["id"], rev=d["rev"])["id"]
    offset = 0
    while offset is not None:
        row = alice("problem", id=v, offset=offset, limit=3)
        assert "shards" not in row and row["total"] == 10
        for idx, c in enumerate(row["cases"], offset):
            assert c["input"] == cases[idx]["input"] and "ref" not in c and c["tier"] == "dev"
        offset = row["next"]
    print("9 MB CLI draft, private shard ACLs and full page traversal passed", flush=True)
    src = dict(language="python", files={"main.py": SOURCE})
    now = int(time.time() * 1000)
    arena = admin(
        "arena", version=v, title="轮换", mode="season", start=now, end=now + 70000, rounds=3
    )
    first, second, _ = sorted(admin("workspace", project=proj)["arenas"], key=lambda x: x["round"])
    assert first["id"] == arena["id"] and first["end"] == second["start"]
    denied(409, alice, "submit", arena=second["id"], **src)
    job = alice("submit", arena=first["id"], **src)["id"]
    assert not a("claim", environment="legacy", profiles=["standard"])
    lease = {}

    def lost(op, data):
        result = a(op, data)
        if op == "checkpoint":
            lease.update(data)
            raise ConnectionAbortedError("simulated runner loss")
        return result

    profiles = images()
    try:
        work(lost, profiles, {})
    except ConnectionAbortedError:
        pass
    assert lease["step"] == 1 and lease["state"] == "42"
    denied(422, a, "checkpoint", lease)
    assert "checks" not in alice("job", id=job)
    print("checkpoint persisted, runner disconnected; waiting for lease expiry", flush=True)

    def takeover(op, data):
        result = b(op, data)
        if op == "claim" and result:
            assert result["resume"]["ms"] == lease["ms"] and result["resume"]["state"] == "42"
        if op == "checkpoint":
            raise AssertionError("first segment replayed")
        return result

    deadline = time.monotonic() + 125
    while not work(takeover, profiles, {}):
        assert time.monotonic() < deadline
        time.sleep(10)
    denied(409, a, "checkpoint", lease)
    done = admin("job", id=job)
    assert done["state"] == "done" and done["scores"]["ms"] > lease["ms"]
    assert alice("board", id=first["id"])["rows"][0]["id"] == job
    denied(409, alice, "submit", arena=first["id"], **src)
    denied(403, bob, "submit", arena=second["id"], parents=[job], **src)
    child = alice("submit", arena=second["id"], parents=[job], **src)["id"]
    assert [x["id"] for x in alice("lineage", id=child)["nodes"]] == [child, job]
    denied(403, bob, "lineage", id=child)
    assert work(b, profiles, {})
    assert alice("job", id=child)["state"] == "done"
    print("resumed cumulative score, stale write rejection, rollover and lineage passed")


if __name__ == "__main__":
    with ExitStack() as stack:
        exercise(stack)
