"""Private stdin bridge for the local author CLI; one build cache per solution."""

import json
import os
import re
import subprocess
import sys

from .judge import evaluate
from .sandbox import docker_env


def pin_local_engine():
    # Inspect local configuration, not the daemon. Freeze the checked endpoint for
    # this dedicated child so switching contexts cannot redirect a later test.
    env = docker_env()
    endpoint = subprocess.check_output(
        ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
        text=True,
        timeout=10,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        env=env,
    ).strip()
    if not re.fullmatch(r"npipe:////\./pipe/[\w.-]+|unix:///(?!/)[\w./ -]+", endpoint) or (
        env.get("DOCKER_HOST") and env["DOCKER_HOST"] != endpoint
    ):
        raise ValueError("local Docker endpoint required")
    os.environ.pop("DOCKER_CONTEXT", None)
    os.environ["DOCKER_HOST"] = endpoint


def check(problem, source):
    reports = []
    cache = {}
    for case in problem["cases"]:
        report = evaluate(problem, case, source, cache=cache, cache_key="solution")
        report.pop("diagnostic", None)
        reports.append(report)
        if report["status"] != "ok":
            break
    return reports


if __name__ == "__main__":
    pin_local_engine()
    json.dump(check(**json.load(sys.stdin)), sys.stdout, allow_nan=False)
