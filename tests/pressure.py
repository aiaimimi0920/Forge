"""Isolated local session load. No origin, credentials or remote bindings as inputs."""

import argparse
import subprocess
from pathlib import Path

from tests.restore import NODE, TESTS, local_sandbox


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--seconds", type=int, default=120)
    args = parser.parse_args()
    if not 5 <= args.seconds <= 1800:
        parser.error("duration must be 5–1800 seconds")
    root, env, _ = local_sandbox(args.directory, ["source"])
    subprocess.run(
        [*NODE, str(TESTS / "pressure.mjs"), str(args.seconds)],
        env=env,
        cwd=root / "source",
        check=True,
        timeout=args.seconds + 90,
        stdin=subprocess.DEVNULL,
    )


if __name__ == "__main__":
    main()
