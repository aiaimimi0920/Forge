"""Read-only evidence checks shared by initial runs, safe retries and update verification."""

import hashlib
import json
import re

from examples.catalog import pack

HEX = r"[a-f0-9]{64}"
ID = r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"

PROBLEM = dict(
    **pack[0](20261225),
    public=False,
    languages=["python"],
    interface="stdio",
    sdk={},
    profile="standard",
    dependencies=[],
    steps=1,
    timeMs=3000,
    memoryMB=256,
    repeat=1,
    policy="any",
    objectives={"score": "max", "ms": "min"},
    feedback="group",
)
CASES = PROBLEM.pop("cases")
SOURCE = dict(**pack[2], params={})


def digest(data, *, ordered=False):
    text = json.dumps(
        data, sort_keys=not ordered, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    )
    return hashlib.sha256(text.encode()).hexdigest()


class Failure(OSError):
    """Only fixed operation labels and HTTP status codes are safe to display."""


def check(ok, op):
    if not ok:
        raise Failure(op)


def identifier(value):
    check(isinstance(value, str) and re.fullmatch(ID, value), "id")
    return value


def result(admin, job, runner, stage):
    r = admin("job", id=job)
    count = 1 if stage == "official" else 2
    check(
        r["id"] == job
        and r["stage"] == stage
        and r["state"] == "done"
        and r["completed"] == r["total"] == len(r["details"]) == count
        and r["scores"]["score"] == 100
        and r["next"] is None,
        "job",
    )
    for index, detail in enumerate(r["details"]):
        check(
            detail["index"] == index
            and detail["runner"] == runner
            and detail["status"] == "ok"
            and detail["score"] == 100
            and detail["ms"] > 0,
            "detail",
        )
    if stage == "final":
        check(all(r["validation"][k]["score"] == 100 for k in ("final", "general")), "validation")
    return r


def cancelled_job(admin, row):
    check(
        row["stage"] == "official"
        and row["state"] == "cancelled"
        and type(row["completed"]) is int
        and row["completed"] == 0
        and row["total"] == 1
        and row["parents"] == []
        and row["note"] == ""
        and not {"scores", "groups", "validation", "failure", "finished"}.intersection(row),
        "cancelled job",
    )
    detail = admin("job", id=row["id"])
    check(detail == dict(**row, next=None, details=[]), "cancelled detail")


def inspect_project(admin, guest, project, *, retry=False):
    ws = admin("workspace", project=project)
    check(
        ws["project"]["id"] == project
        and ws["project"]["public"] is False
        and ws["project"]["language"] == "python"
        and re.fullmatch(r"F002-managed-[a-f0-9]{12}", ws["project"]["name"])
        and ws["tasks"] == []
        and "cloud" not in ws,
        "project",
    )
    check(all(len(ws[k]) == 1 for k in ("drafts", "versions", "arenas")), "arena")
    draft, version, arena = (ws[k][0] for k in ("drafts", "versions", "arenas"))
    people, jobs = ws["people"], ws["jobs"]
    count = len(jobs) if retry else len(jobs) - 2
    check(
        count >= int(retry)
        and len(people) == count + int(not retry)
        and len(ws["packages"]) == int(not retry)
        and arena["submissions"] == len(people),
        "history",
    )
    rows = [draft, version, arena, *jobs, *people, *ws["packages"]]
    check(len({identifier(r["id"]) for r in rows}) == len(rows), "id")
    check(all(r["scope"] == project for r in rows), "scope")
    for person in people:
        check(
            person["role"] == "runner"
            and person["project"] == project
            and re.fullmatch(r"F002-[a-f0-9]{12}", person["name"])
            and person["trusted"] is True
            and person.get("revoked") is True
            and person["canRotate"] is False
            and person["location"] == "local"
            and person["types"] == ["optimization"]
            and person["languages"] == ["python"]
            and person["profiles"] == ["standard"],
            "revocation",
        )
    check(
        version["public"] is False
        and version["code"] == "F002"
        and version["languages"] == ["python"]
        and version["title"] == PROBLEM["title"]
        and version["type"] == "optimization"
        and arena["title"] == "F002"
        and arena["sharing"] == "private"
        and arena["mode"] == "challenge"
        and arena["version"] == version["id"]
        and not arena.get("frozen"),
        "arena",
    )
    doc = admin("edit", id=draft["id"])
    left, right = doc["problem"]["shards"]
    check(
        left != right
        and doc["id"] == draft["id"]
        and doc["scope"] == project
        and doc["owner"] == draft["owner"] == "admin"
        and doc["hash"] == doc["published"] == draft["published"]
        and re.fullmatch(HEX, doc["hash"])
        and doc["problem"] == dict(**PROBLEM, shards=[left, right]),
        "draft",
    )
    shards = [admin("readshard", id=identifier(key)) for key in (left, right)]
    check(shards == [dict(id=left, cases=CASES[:2]), dict(id=right, cases=CASES[2:])], "shards")
    view = admin("problem", id=version["id"])
    visible = {k: v for k, v in PROBLEM.items() if k != "checker"}
    check(view == dict(**visible, cases=CASES[:2], total=2, next=None), "problem")
    for op, target in (("workspace", project), ("problem", version["id"]), ("board", arena["id"])):
        guest(op, {"project" if op == "workspace" else "id": target}, deny=403)
    for row in jobs:
        check(
            row["owner"] == "admin"
            and row["arena"] == arena["id"]
            and row["version"] == version["id"]
            and row["language"] == "python"
            and row["params"] == {}
            and admin("source", id=row["id"]) == SOURCE,
            "source",
        )
    board = admin("board", id=arena["id"])
    if retry:
        check(
            board["rows"] == [] and board["ranks"]["score"] == [] and board["pareto"] == [], "board"
        )
    # Require the exact sequence of known commits. No pending grants, infra results,
    # extra submissions or truncated audit pages can qualify as a cancelled run.
    expected = [
        ("project", project),
        ("shard", left),
        ("shard", right),
        ("draft", draft["id"]),
        ("publish", version["id"]),
        ("arena", arena["id"]),
    ]
    for index in range(count):
        row, person = jobs[index], people[index]
        cancelled_job(admin, row)
        expected.extend(
            [
                ("access", person["id"]),
                ("submit", row["id"]),
                ("cancel", row["id"]),
                ("revoke", person["id"]),
            ]
        )
    history = [(op, target, "admin") for op, target in expected]
    if not retry:
        official, final = jobs[-2:]
        runner = people[-1]["id"]
        check(
            official["stage"] == "official"
            and final["stage"] == "final"
            and final["parents"] == [official["id"]],
            "jobs",
        )
        history.extend(
            [
                ("access", runner, "admin"),
                ("submit", official["id"], "admin"),
                ("result", official["id"], runner),
                ("final", final["id"], "admin"),
                ("result", final["id"], runner),
                ("result", final["id"], runner),
                ("archive", ws["packages"][0]["id"], "admin"),
                ("revoke", runner, "admin"),
            ]
        )
    audit = admin("audit", project=project)
    check(
        audit["next"] is None
        and all(e["scope"] == project for e in audit["events"])
        and [(e["operation"], e["target"], e["actor"]) for e in reversed(audit["events"])]
        == history,
        "audit",
    )
    return ws, doc, shards, view, board, audit


def snapshot(admin, guest, origin, project):
    ws, doc, shards, view, board, audit = inspect_project(admin, guest, project)
    arena, version, package = (ws[k][0] for k in ("arenas", "versions", "packages"))
    runner = ws["people"][-1]["id"]
    jobs = {j["stage"]: j["id"] for j in ws["jobs"][-2:]}
    results = [result(admin, job, runner, stage) for stage, job in sorted(jobs.items())]
    check(
        all(r["arena"] == arena["id"] and r["version"] == version["id"] for r in results), "source"
    )
    (row,) = board["rows"]
    check(
        board["ranks"]["score"] == [jobs["official"]]
        and row["id"] == jobs["official"]
        and row["scores"]["score"] == 100,
        "board",
    )
    export = admin("export", id=package["id"])
    check(
        package["job"] == jobs["final"]
        and package["version"] == version["id"]
        and export["manifest"] == package
        and export["source"] == SOURCE
        and export["sha256"] == digest(export["source"], ordered=True),
        "export",
    )
    guest("export", id=package["id"], deny=403)
    return digest([origin, ws, doc, shards, view, results, board, export, audit])
