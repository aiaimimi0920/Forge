"""Standalone consumer for an audited F002 CLI export. No Forge imports or network."""

import json
import os
import subprocess
import sys
from pathlib import Path


def plan(directory, capacity, goods):
    root = directory.resolve(strict=True)
    config = json.loads((root / "forge.json").read_text(encoding="utf-8"))
    if config["manifest"]["language"] != "python" or config["interface"] != "stdio":
        raise ValueError("F002 Python stdio package required")
    # Only use reviewed algorithms here; this sample is not the sandbox.
    result = subprocess.run(
        [sys.executable, "-B", "-I", str(root / "src/main.py")],
        cwd=root,
        input=json.dumps([capacity, goods]),
        capture_output=True,
        text=True,
        timeout=3,
        check=True,
        env={
            **{k: os.environ[k] for k in ("SYSTEMROOT", "PATH") if k in os.environ},
            "FORGE_PARAMS": json.dumps(config["params"]),
        },
    )
    picked = list(map(int, result.stdout.split()))
    if len(set(picked)) != len(picked) or not all(0 <= i < len(goods) for i in picked):
        raise ValueError("invalid resource index")
    cost = sum(goods[i][0] for i in picked)
    if cost > capacity:
        raise ValueError("capacity exceeded")
    return {"picked": picked, "cost": cost, "value": sum(goods[i][1] for i in picked)}


if __name__ == "__main__":
    print(json.dumps(plan(Path(sys.argv[1]), 7, [(3, 9), (4, 10), (6, 16)])))
