import json
import secrets
import sys
from pathlib import Path

from .extra import CATALOG

if __name__ == "__main__":
    code = sys.argv[1]
    generate, base, better, wrong = next(row for row in CATALOG if row[0](1)["code"] == code)
    p = generate(secrets.randbits(64))
    if p["type"] == "benchmark":
        p["node"] = sys.argv[2]
    dest = Path("private") / code
    dest.mkdir(parents=True, exist_ok=False)
    for name, data in [("problem", p), ("baseline", base), ("improved", better), ("wrong", wrong)]:
        (dest / (name + ".json")).write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    print(dest)
