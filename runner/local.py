import json
import sys
from pathlib import Path

from .judge import evaluate

if __name__ == "__main__":
    problem, source = [json.loads(Path(p).read_text(encoding="utf-8")) for p in sys.argv[1:]]
    cases = [t for t in problem["cases"] if t["tier"] in ("sample", "dev")]
    if not cases or problem.get("profile", "standard") != "standard":
        raise ValueError("no public cases or custom profile required")
    failed = False
    for case in cases:
        result = evaluate(problem, case, source)
        failed |= result["status"] != "ok"
        print(json.dumps(result))
    sys.exit(int(failed))
