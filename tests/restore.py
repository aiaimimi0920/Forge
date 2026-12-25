"""Round-trip synthetic F002 through separate local Wrangler D1 and R2 stores."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from tests.managed import READS, Failure, check
from tests.test_managed import BASE, ORIGIN, SEED, ManagedTests

TESTS = Path(__file__).resolve().parent
NODE = ["node", "--import", (TESTS / "restore-offline.mjs").as_uri()]


def isolated_env(root):
    home = root / "profile"
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR") if k in os.environ}
    for key in (
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "TEMP",
        "TMP",
        "TMPDIR",
    ):
        env[key] = str(home)
    return dict(
        env,
        FORGE_RESTORE_ROOT=str(root),
        WRANGLER_SEND_METRICS="false",
        WRANGLER_WRITE_LOGS="false",
        WRANGLER_HIDE_BANNER="true",
        CLOUDFLARE_CF_FETCH_ENABLED="false",
        CI="true",
    )


@contextmanager
def worker(folder, env, phase):
    # Reuse the offline transport, synthetic Runner and dummy credentials only. Never
    # start the test class's in-memory DB: each phase gets a new local bindings process.
    case = ManagedTests()
    with subprocess.Popen(
        [*NODE, str(TESTS / "restore-worker.mjs"), phase],
        cwd=folder,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as node:
        case.node = node
        try:
            case.setUp()
            yield case
        finally:
            case.doCleanups()
            node.stdin.close()
            try:
                node.wait(timeout=30)
            except subprocess.TimeoutExpired:
                node.kill()
                raise
    check(node.returncode == 0, "local Worker bridge")


def verify(folder, env, receipt):
    revision = "d" * 40
    options = [
        "--origin",
        ORIGIN,
        "--sha",
        revision,
        "--action",
        "verify",
        "--project",
        receipt["project"],
        "--proof",
        receipt["proof"],
    ]
    for phase in ("missing", "verify"):
        with worker(folder, env, phase) as case:
            case.sha = revision
            if phase == "missing":
                # Without the separate object archive even an intact SQL dump is insufficient.
                with case.assertRaisesRegex(Failure, "^edit HTTP 503$"):
                    case.invoke(options)
                case.assertIn(("edit", 503), case.ops)
            else:
                case.assertEqual(case.invoke(options), receipt)
            case.evaluate.assert_not_called()
            check(all(op in READS for op, _ in case.ops), "unexpected write")


def exercise(directory):
    if os.name == "nt":
        check(directory.absolute().drive.upper() == "C:", "local directory required")
    root = directory.resolve()
    if os.name == "nt":
        check(root.drive.upper() == "C:", "local directory required")
    root.mkdir(exist_ok=False)
    env = isolated_env(root)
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
            [*NODE, str(cli), *args, "--local"],
            check=True,
            cwd=root / folder,
            stdout=subprocess.PIPE,
            env=env,
            stdin=subprocess.DEVNULL,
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
    with worker(root / "source", env, "seed") as case:
        receipt = case.invoke(BASE + SEED)
        case.assertEqual(case.evaluate.call_count, 3)
    run("d1", "export", "DB", "--output", "backup.sql")
    key = "forge-local-private/backup/fixture.sql"
    run("r2", "object", "put", key, "--file", "backup.sql")
    run("r2", "object", "get", key, "--file", "readback.sql")

    def digest(path):
        return hashlib.sha256(path.read_bytes()).digest()

    backup = root / "source" / "backup.sql"
    readback = root / "source" / "readback.sql"
    check(backup.stat().st_size and digest(backup) == digest(readback), "SQL readback")
    run("d1", "execute", "DB", "--file", str(readback), folder="restored")
    info = json.loads(
        run(
            "d1",
            "execute",
            "DB",
            "--command",
            "SELECT id,json_extract(data,'$.name') AS name,"
            "(SELECT count(*) FROM d1_migrations) AS migrations FROM records WHERE id='fixture'",
            "--json",
            folder="restored",
        )
    )
    expected = dict(
        id="fixture", name="备份演练", migrations=len(list(Path("migrations").glob("*.sql")))
    )
    check(
        len(info) == 1 and info[0]["success"] is True and info[0]["results"] == [expected],
        "restored fixture and migrations",
    )
    print("local D1 export → R2 put/get → SHA-256 → separate D1 restore and migrations verified")
    verify(root / "restored", env, receipt)
    print("F002 synthetic: SQL-only edit rejected (503); R2 objects and business proof verified")


if __name__ == "__main__":
    exercise(Path(sys.argv[1]))
