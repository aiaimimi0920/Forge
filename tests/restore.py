"""Round-trip an isolated synthetic D1 database through local Wrangler R2."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


def exercise(directory):
    root = directory.resolve()
    root.mkdir(exist_ok=False)
    config = json.loads(Path("wrangler.jsonc").read_text(encoding="utf-8"))
    config = {k: config[k] for k in ["name", "compatibility_date", "d1_databases", "r2_buckets"]}
    cli = Path("node_modules/wrangler/bin/wrangler.js").resolve()
    for target in ["source", "restored"]:
        folder = root / target
        folder.mkdir()
        (folder / "wrangler.json").write_text(json.dumps(config), encoding="utf-8")
        shutil.copytree("migrations", folder / "migrations")

    def run(*args, folder="source"):
        return subprocess.run(
            ["node", str(cli), *args, "--local"],
            check=True,
            cwd=root / folder,
            stdout=subprocess.PIPE,
            env={
                **os.environ,
                "WRANGLER_SEND_METRICS": "false",
                "WRANGLER_HIDE_BANNER": "true",
                "CI": "true",
            },
            timeout=60,
        ).stdout

    run("d1", "migrations", "apply", "DB", "--force")
    run(
        "d1",
        "execute",
        "DB",
        "--command",
        "INSERT INTO records(id,scope,kind,created,data) VALUES('fixture','root','project',1,json_object('name','备份演练'))",
    )
    run("d1", "export", "DB", "--output", "backup.sql")
    key = "forge-local-private/backup/fixture.sql"
    run("r2", "object", "put", key, "--file", "backup.sql")
    run("r2", "object", "get", key, "--file", "readback.sql")

    def digest(path):
        return hashlib.sha256(path.read_bytes()).digest()

    backup = root / "source" / "backup.sql"
    readback = root / "source" / "readback.sql"
    assert backup.stat().st_size and digest(backup) == digest(readback)
    run("d1", "execute", "DB", "--file", str(readback), folder="restored")
    info = json.loads(
        run(
            "d1",
            "execute",
            "DB",
            "--command",
            "SELECT id,json_extract(data,'$.name') AS name,(SELECT count(*) FROM d1_migrations) AS migrations FROM records",
            "--json",
            folder="restored",
        )
    )
    assert info[0]["results"] == [
        dict(id="fixture", name="备份演练", migrations=len(list(Path("migrations").glob("*.sql"))))
    ]
    print("local D1 export → R2 put/get → SHA-256 → separate D1 restore and migrations verified")


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
