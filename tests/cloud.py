"""No cloud driver. Only local D1 state transitions, no credentials for providers."""

import time
from contextlib import ExitStack
from pathlib import Path

from examples.catalog import pack
from tests.recovery import client, denied


def verify(cleanup):
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="云池状态机 · 离线验证", language="python")["id"]
    node = admin(
        "access", project=project, name="offline", role="runner", location="cloud", trusted=True
    )
    cleanup.callback(admin, "revoke", id=node["id"])
    expiry = int(time.time() * 1000) + 3600000
    vm = dict(
        projectId="fixture-test",
        zone="fixture-zone",
        instance="fixture-node",
        instanceId="42",
        node=node["id"],
        maxSeconds=60,
        reserveMicros=5,
    )
    opts = dict(project=project, expires=expiry, creditMicros=10, budgetMicros=10)
    pool = admin("pool", **opts, pool=[vm], idleSeconds=60)
    assert pool["paused"]
    denied(409, admin, "cloudcontrol", **opts, rev=pool["rev"], paused=False)
    assert admin("cloudnext", project=project) is None
    p = pack[0](123)
    p["policy"] = "cloud"
    d = admin("draft", project=project, problem=p)
    v = admin("publish", id=d["id"], rev=d["rev"])
    a = admin("arena", version=v["id"], title="仅状态机")
    j = admin("submit", arena=a["id"], **pack[2])
    cleanup.callback(admin, "cancel", id=j["id"])

    def renew(state, receipt):
        checked = admin(
            "cloudbill",
            project=project,
            rev=state["rev"],
            receipt=receipt * 64,
            asOf=int(time.time() * 1000),
            validUntil=expiry,
            billedMicros=0,
            balanceMicros=10,
        )
        admin("cloudcontrol", **opts, rev=checked["rev"], paused=False)

    assert admin("cloudnext", project=project) is None
    renew(pool, "b")
    start = admin("cloudnext", project=project)
    assert start["action"] == "start" and admin("cloudnext", project=project) is None
    admin("cloudack", project=project, operation=start["operation"], outcome="unknown")
    state = admin("cloudstate", project=project)
    assert state["paused"] and state["spent"] == 5
    denied(409, admin, "cloudcontrol", **opts, rev=state["rev"], paused=False)
    c = admin(
        "cloudreconcile",
        project=project,
        operation=start["operation"],
        instanceId="42",
        rev=state["rev"],
        outcome="stopped",
    )
    denied(409, admin, "cloudcontrol", **opts, rev=c["rev"], paused=False)
    renew(c, "c")
    again = admin("cloudnext", project=project)
    assert again["operation"] != start["operation"]
    admin("cloudack", project=project, operation=again["operation"], outcome="running")
    state = admin("cloudstate", project=project)
    admin("cloudcontrol", **opts, rev=state["rev"], paused=True)
    stop = admin("cloudnext", project=project)
    assert stop["action"] == "stop"
    admin("cloudack", project=project, operation=stop["operation"], outcome="stopped")
    state = admin("cloudstate", project=project)
    assert state["pool"][0]["starts"] == 1 and state["spent"] == 10
    receipt = dict(
        project=project,
        rev=state["rev"],
        asOf=int(time.time() * 1000),
        validUntil=expiry,
        billedMicros=8,
        balanceMicros=2,
        receipt="a" * 64,
    )
    state = admin("cloudbill", **receipt)
    assert state["statement"]["reservedAt"] == 10
    denied(422, admin, "cloudbill", **{**receipt, "rev": state["rev"]})
    admin(
        "cloudcontrol",
        **{**opts, "creditMicros": 100, "budgetMicros": 100},
        rev=state["rev"],
        paused=False,
    )
    assert admin("cloudnext", project=project) is None
    print(
        "local cloud control: pause, unknown, reconciliation, stop, exhaustion passed; no provider calls"
    )


if __name__ == "__main__":
    with ExitStack() as cleanup:
        verify(cleanup)
