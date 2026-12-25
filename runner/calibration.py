"""Measure one trusted image under the same CPU and network limits as judging."""

import hashlib
import json
import os

from .sandbox import run

PROGRAM = """value = 0
for n in range(5_000_000):
    value = (value + n*n) % 1000000007
print(value)"""


def inventory(profiles):
    dependencies = json.loads(os.environ.get("FORGE_DEPENDENCIES", "{}"))
    env = hashlib.sha256(json.dumps([profiles, dependencies], sort_keys=True).encode()).hexdigest()
    return dict(environment=env, profiles=list(profiles), dependencies=dependencies, segmented=True)


def calibrate(call, profiles, profile):
    image = profiles[profile]
    samples = []
    expected = 4_999_999 * 5_000_000 * 9_999_999 // 6 % 1000000007
    for i in range(8):
        result = run(
            image, dict(mode="run", input="", files={"main.py": PROGRAM}, timeMs=15000), 256, 15
        )
        if result["output"].strip() != str(expected):
            raise ValueError("unexpected calibration result")
        if i:
            samples.append(result["ms"])
    return call(
        "calibrate",
        dict(**inventory(profiles), profile=profile, samples=samples, workload="sum_squares_v2"),
    )
