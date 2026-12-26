"""Local, opt-in Race20 regression: two real runs, three Docker workers, 45s leases."""

import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

from runner.__main__ import images, work
from tests.recovery import client

SOLUTION = "import time\nx,t=map(int,input().split())\ntime.sleep(t)\nprint(x*x)\n"


def problem():
    cases = []
    tiers = ["sample", "dev"] + ["official"] * 24 + ["final", "final", "general", "general"]
    delays = [0, 0] + [120] * 3 + [1] * 21 + [12] * 4
    for i, (tier, delay) in enumerate(zip(tiers, delays, strict=True), 1):
        x = i * 7919 % 101 - 50
        cases.append(dict(tier=tier, input=f"{x} {delay}", expected=str(x * x)))
    return dict(
        title="延迟平方",
        code="Race20",
        type="standard",
        public=False,
        languages=["python"],
        statement="输入 x 和 t，等待 t 秒后输出 x 的平方。",
        timeMs=155000,
        memoryMB=128,
        policy="local",
        cases=cases,
    )


def run_round(admin, member, arena, agents, profiles, recovering):
    job = member("submit", arena=arena, language="python", files={"main.py": SOLUTION})["id"]
    start = time.monotonic()
    first = threading.Event()

    def drive(i):
        worker = client(agents[i]["token"], short_lease=True, recovering=recovering and i == 0)
        cache, indices, renewals = {}, [], 0

        def call(op, data):
            nonlocal renewals
            result = worker(op, data)
            if op == "claim" and result:
                assert result["job"] == job and result["leaseSeconds"] == 45
                indices.append(result["index"])
                if i == 0:
                    first.set()
            elif op == "heartbeat":
                renewals += 1
            return result

        if i:
            assert first.wait(20)
        while time.monotonic() - start < 330:
            if not work(call, profiles, cache):
                if member("job", id=job)["state"] not in ("queued", "running"):
                    return indices, renewals
                time.sleep(2)
        raise TimeoutError("mixed lease run did not finish")

    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(drive, range(3)))
    done = admin("job", id=job, limit=24)
    assert done["state"] == "done" and done["completed"] == 24 and done["scores"]["score"] == 1
    assert len(done["details"]) == 24 and not any(d.get("retries") for d in done["details"])
    assert sorted(idx for ids, _ in results for idx in ids) == list(range(24))
    assert results[0][0][0] == (3 if recovering else 0)
    if recovering:
        assert any(idx < 3 for idx in results[0][0][:3]), "long case starved after link check"
    assert sum(n for _, n in results) >= 30
    print(
        f"recovering={recovering} 24/24 {time.monotonic() - start:.1f}s indices/renewals={results}",
        flush=True,
    )


def exercise(cleanup):
    profiles = images()
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="混合续租 · " + secrets.token_hex(3), language="python")["id"]

    def grant(role):
        row = admin("access", project=project, name=role, role=role, trusted=True)
        cleanup.callback(admin, "revoke", id=row["id"])
        return row

    agents = [grant("runner") for _ in range(3)]
    member = client(grant("member")["token"])
    draft = admin("draft", project=project, problem=problem())
    version = admin("publish", id=draft["id"], rev=draft["rev"])
    arena = admin("arena", version=version["id"], title="混合续租", sharing="private")["id"]
    for recovering in (False, True):
        run_round(admin, member, arena, agents, profiles, recovering)


if __name__ == "__main__":
    with ExitStack() as stack:
        exercise(stack)
