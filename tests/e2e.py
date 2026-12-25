"""Local-only real Worker + Docker run. No cloud credentials or synthetic scores."""

import os
import secrets
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError

from examples.extra import CATALOG
from runner.__main__ import api, images, work
from runner.calibration import calibrate


def main(cleanup):
    os.environ["FORGE_URL"] = "http://127.0.0.1:8791"
    root = Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0]

    def call(op, **data):
        os.environ["FORGE_KEY"] = root
        return api(op, data)

    project = call("project", name="实验场 · " + secrets.token_hex(3), language="python")["id"]
    nodes = []
    for i in (1, 2):
        node = call(
            "access",
            project=project,
            name="本机节点 " + str(i),
            role="runner",
            trusted=True,
            calibrated=True,
        )
        nodes.append(node)
        cleanup.callback(call, "revoke", id=node["id"])
    profiles = images()
    os.environ["FORGE_KEY"] = nodes[0]["token"]
    measurement = calibrate(api, profiles, "standard")
    assert measurement["medianMs"] > 0
    print("measured baseline", measurement["medianMs"], "ms, MAD", measurement["madMs"], flush=True)
    assert measurement["stable"], "calibration noise exceeds 15% MAD; use a quiet node"
    cache = {}

    def run(node):
        os.environ["FORGE_KEY"] = node["token"]
        assert work(api, profiles, cache)

    for index, (generate, baseline, better, wrong) in enumerate(CATALOG):
        p = generate(secrets.randbits(48))
        if p["type"] == "benchmark":
            p["node"] = nodes[0]["id"]
        draft = call("draft", project=project, problem=p)
        v = call("publish", id=draft["id"], rev=draft["rev"])
        a = call("arena", version=v["id"], title=p["code"] + " · " + p["title"])
        j = call("submit", arena=a["id"], **better)
        run(nodes[index % 2])
        result = call("job", id=j["id"])
        assert result["state"] == "done", (
            p["code"],
            result.get("failure"),
            [r.get("diagnostic") for r in result["details"]],
        )
        assert call("board", id=a["id"])["rows"][0]["id"] == j["id"]
        if index == 1:
            f = call("final", id=j["id"])
            run(nodes[0])
            run(nodes[1])
            b = call("archive", id=f["id"])
            export = call("export", id=b["id"])
            assert export["source"]["files"] == better["files"]
            from runner.judge import evaluate

            independently = evaluate(
                {"type": "standard"},
                {"input": "[4,[[3,9],[4,10]]]", "expected": "1"},
                export["source"],
            )
            assert independently["status"] == "ok"
        print(p["code"], result["scores"], flush=True)


if __name__ == "__main__":
    try:
        with ExitStack() as cleanup:
            main(cleanup)
    except HTTPError as e:
        print(e.code, e.read().decode()[:400])
        raise
