"""Retain one real Docker lease past its original expiry under heartbeat renewal."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from threading import Event

from runner.__main__ import images, work
from tests.recovery import client


def exercise(cleanup):
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="长任务续租", language="python")["id"]

    def grant():
        row = admin("access", project=project, name="long-run", role="runner", trusted=True)
        cleanup.callback(admin, "revoke", id=row["id"])
        return client(row["token"])

    a, b = grant(), grant()
    p = dict(
        code="Long",
        title="长任务续租",
        statement="Echo the value.",
        type="standard",
        timeMs=125000,
        cases=[dict(tier="official", input="5", expected="5")],
    )
    d = admin("draft", project=project, problem=p)
    v = admin("publish", id=d["id"], rev=d["rev"])
    arena = admin("arena", version=v["id"], title="长任务")
    job = admin(
        "submit",
        arena=arena["id"],
        language="python",
        files={"main.py": "import time; time.sleep(106); print(input())"},
    )
    renewed = Event()
    beats = []

    def call(op, data):
        result = a(op, data)
        if op == "heartbeat":
            beats.append(result["until"])
            if len(beats) == 4:
                renewed.set()
        return result

    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(work, call, images(), {})
        assert renewed.wait(120) and len(set(beats)) >= 4
        assert not b("claim", environment="unavailable", profiles=["standard"])
        assert future.result(timeout=30)
    report = admin("job", id=job["id"])
    assert report["state"] == "done" and report["scores"]["ms"] >= 106000
    print("106 s elapsed, four heartbeats, takeover denied, independent verdict passed")


if __name__ == "__main__":
    with ExitStack() as stack:
        exercise(stack)
