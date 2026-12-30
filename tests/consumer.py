"""Exercise CLI export and feed a reviewed example to a separate application."""

import json
import os
import subprocess
import sys
from pathlib import Path

from examples.catalog import pack
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def client(key):
    def query(op, **data):
        req = Request('http://127.0.0.1:8791/api/' + op, json.dumps(data).encode(),
                      headers={'Content-Type':'application/json', 'Authorization':'Bearer '+key})
        with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=30) as res:
            return json.load(res)
    return query


def check(destination):
    key = Path(".dev.vars").read_text().split("FORGE_ADMIN_KEY=")[1].splitlines()[0]
    admin = client(key)
    for p in reversed(admin("projects")):
        if not p["name"].startswith("实验场 · "):
            continue
        w = admin("workspace", project=p["id"])
        selected = next(
            (
                b
                for b in w["packages"]
                if any(v["id"] == b["version"] and v["code"] == "F002" for v in w["versions"])
            ),
            None,
        )
        if selected:
            break
    else:
        raise RuntimeError('archive the reviewed F002 fixture first')
    subprocess.run(
        ["node", "tools/forge.js", "export", "-", str(destination)],
        input=json.dumps(dict(id=selected["id"])),
        text=True,
        check=True,
        env={**os.environ, "FORGE_KEY": key, "FORGE_URL": "http://127.0.0.1:8791"},
    )
    actual = (destination / "src/main.py").read_text(encoding="utf-8")
    if actual != pack[2]["files"]["main.py"]:
        raise ValueError("not the reviewed fixture")
    report = json.loads(
        subprocess.check_output(
            [sys.executable, "-I", "-B", "examples/supply_consumer/plan.py", str(destination)]
        )
    )
    assert report == {"picked": [0, 1], "cost": 7, "value": 19}, report
    print("CLI export + independent consumer passed:", report)


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve())
