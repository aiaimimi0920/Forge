"""Local protocol proposals (not AI); real competition, search, execution and final tests."""

import secrets
from contextlib import ExitStack
from pathlib import Path

from runner.__main__ import images, work

from .recovery import client, denied

SOLUTIONS = [
    "print(sum(map(int,input().split())))",
    "a,b=map(int,input().split()); print(a+b)",
    'import json, os\np=json.loads(os.environ["FORGE_PARAMS"])\na,b=map(int,input().split())\nprint(sum([a,b]) if p.get("mode",0) else a+b)',
]


def run(cleanup):
    admin = client(Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0])
    project = admin("project", name="演化验证 · " + secrets.token_hex(3), language="python")["id"]

    def grant(name, role):
        item = admin("access", project=project, name=name, role=role, trusted=True)
        cleanup.callback(admin, "revoke", id=item["id"])
        return item["id"], client(item["token"])

    _, runner = grant("local", "runner")
    _, director = grant("orchestrator", "director")
    agents = [
        dict(id=grant(name, "agent")[0], model="fixture", strategy=name)
        for name in ("left", "right")
    ]
    profiles, cache = images(), {}
    cases = [
        dict(tier=t, input=f"{n} 9", expected=str(n + 9))
        for n, t in enumerate(["sample", "dev", "official", "final", "general"])
    ]
    draft = admin(
        "draft",
        project=project,
        problem=dict(
            code="ADD",
            title="合并",
            type="standard",
            statement="读入两个整数并输出和。",
            cases=cases,
        ),
    )
    version = admin("publish", id=draft["id"], rev=draft["rev"])["id"]
    arena = admin("arena", title="协作", version=version, sharing="collab")["id"]
    config = dict(
        arena=arena,
        language="python",
        agents=agents,
        strategy="agent",
        independentRounds=1,
        limit=3,
        minutes=10,
        tokens=3000,
        micros=15,
        callTokens=1000,
        callMicros=5,
    )
    denied(422, admin, "research", dict(config, language="cpp"))
    denied(422, admin, "research", dict(config, agents=agents[:1] * 2))
    denied(
        422,
        admin,
        "research",
        arena=arena,
        strategy="grid",
        limit=2,
        minutes=1,
        space={"mode": [0, 1]},
    )
    task = admin("research", config)["id"]
    jobs = []
    for i, source in enumerate(SOLUTIONS):
        tick = director("tick", id=task)
        assert tick["state"] == "generate" and tick["profile"] == agents[i % 2]
        assert tick["independent"] == (i < 2) and tick["language"] == "python"
        assert [c["tier"] for c in tick["cases"]] == ["sample", "dev"] and "checker" not in tick
        assert len(tick["recent"]) == (i == 2)
        assert {r["id"] for r in tick["references"] if r["forkable"]} == (
            set(jobs) if i == 2 else set()
        )
        proposal = dict(
            id=task,
            token=tick["token"],
            files={"main.py": source},
            note="fixture",
            tokens=400,
            micros=3,
        )
        if i == 1:
            denied(403, director, "proposal", **proposal, parents=jobs)
        job = director("proposal", **proposal, parents=jobs if i == 2 else [])["job"]
        jobs.append(job)
        assert work(runner, profiles, cache) and admin("job", id=job)["state"] == "done"
    assert director("tick", id=task)["reason"] == "limit"
    assert len(admin("lineage", id=jobs[-1])["nodes"]) == 3
    saved = admin("workspace", project=project)["tasks"][-1]
    assert (saved["spentTokens"], saved["spentMicros"]) == (1200, 9)
    print(
        "cold start, independent proposals and two-parent merge passed (fixed sources; no model calls)",
        flush=True,
    )
    for strategy in ["grid", "random", "ablation", "evolution", "bayes"]:
        seeds = [1, 2] if strategy == "grid" else [1]
        limit = 2 * len(seeds)
        task = admin(
            "research",
            arena=arena,
            base=jobs[-1],
            strategy=strategy,
            limit=limit,
            minutes=10,
            seeds=seeds,
            space={"mode": [0, 1]},
        )["id"]
        for _ in range(limit):
            sent = director("tick", id=task)
            assert sent["state"] == "submitted" and work(runner, profiles, cache)
        assert director("tick", id=task)["reason"] == "limit"
        saved = admin("workspace", project=project)["tasks"][-1]
        assert len(saved["history"]) == 2 and len(saved["analysis"]["pareto"]) == 2
        assert {h["params"]["mode"] for h in saved["history"]} == {0, 1}
        assert all(
            len(h["samples"]) == len(seeds) and h["scores"]["score"] == 1 for h in saved["history"]
        )
        print(strategy, limit, "Docker runs passed", flush=True)
    final = admin("final", id=saved["analysis"]["best"]["id"])["id"]
    assert work(runner, profiles, cache) and work(runner, profiles, cache)
    package = admin("archive", id=final)
    assert admin("export", id=package["id"])["source"]["files"]["main.py"] == SOLUTIONS[-1]
    print("selected candidate: final, generalization, archive and export passed")


if __name__ == "__main__":
    with ExitStack() as stack:
        run(stack)
