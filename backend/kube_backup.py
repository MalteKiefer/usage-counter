"""Encrypted, verified disaster recovery backups for Kubernetes CronJobs."""

import io
import json
import logging
import os
import re
import subprocess
import sys
import tarfile
from pathlib import Path
from uuid import uuid4

from psycopg.conninfo import conninfo_to_dict

from scripts import external_backup

from . import db, storage_config
from .restic import SNAPSHOT

RECOVERY = Path("/recovery")
LOCAL = "/restic"
DATABASE = "usage-postgresql.dump"
CONFIG = "usage-config.tar"
RESTIC = ["restic", "--no-cache", "--retry-lock", "90s"]
# Only paths and nonsecret connection settings may reach the export command line.
SOURCE_ENV = (
    "PATH",
    "DATA_DIR",
    "STORAGE_MASTER_KEY_FILE",
    "POSTGRES_HOST",
    "POSTGRES_PORT",
    "POSTGRES_USER",
    "POSTGRES_DB",
    "POSTGRES_PASSWORD_FILE",
    "DATABASE_URL_FILE",
    "PGSSLMODE",
    "PGSSLROOTCERT",
)


def require(ok):
    if not ok:
        raise ValueError("Invalid backup input or incomplete snapshot")


def destination(env):
    repo = env["RESTIC_REPOSITORY"]
    require(env["RESTIC_PASSWORD"])
    result = {"PATH": env["PATH"], "RESTIC_REPOSITORY": repo, "RESTIC_PASSWORD": env["RESTIC_PASSWORD"]}
    if repo != LOCAL:
        match = re.fullmatch(r"s3:https://s3\.([a-z0-9-]+)\.backblazeb2\.com/([^/]+)/(.+)", repo)
        require(match and storage_config.REGION.fullmatch(match[1]))
        require(storage_config.valid_bucket(match[2]) and storage_config.valid_prefix(match[3]))
        key_id, key = storage_config.credentials(env["AWS_ACCESS_KEY_ID"], env["AWS_SECRET_ACCESS_KEY"])
        result.update(AWS_DEFAULT_REGION=match[1], AWS_ACCESS_KEY_ID=key_id, AWS_SECRET_ACCESS_KEY=key)
    return result


def configuration(key):
    """Snapshot projected volume contents, never its symlinks or the destination credentials."""
    content = io.BytesIO()
    with tarfile.open(fileobj=content, mode="w") as archive:

        def add(name, data):
            member = tarfile.TarInfo(name)
            member.mode = 0o600
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))

        # Kubelet switches ..data atomically. Read a single generation.
        current = RECOVERY / "..data"
        folder = current.resolve(strict=True) if current.is_symlink() else RECOVERY
        require(folder.is_relative_to(RECOVERY))
        files = sorted(folder.iterdir())
        require({"runtime.json", "password"} <= {item.name for item in files})
        for path in files:
            require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", path.name))
            value = storage_config.read_private(str(path), 2**20)
            if path.name == "runtime.json":
                expected = json.loads(value)
                require(isinstance(expected, dict) and all(os.environ.get(k) == v for k, v in expected.items()))
            add("config/" + path.name, value)
            require(content.tell() <= 8 * 2**20)
        require(content.tell() and len(key) == 32)
        add("vault-key", key)
    return content.getvalue()


def emit(source):
    """Run inside restic with a clean environment. A failed producer must abort the snapshot."""
    if source == DATABASE:
        params = conninfo_to_dict(db.database_url(os.environ))
        allowed = {"host", "port", "dbname", "user", "password", "options", "sslmode", "sslrootcert"}
        require(params.keys() <= allowed)
        pg = {"PG" + k.upper(): v for k, v in params.items() if k != "dbname"}
        pg["PGDATABASE"] = params["dbname"]
        os.execvpe(
            "pg_dump",
            [
                "pg_dump",
                "--no-password",
                "--format=custom",
                "--no-owner",
                "--no-acl",
                # Restore empty volatile state, never reauthorize a previous prune preview.
                "--exclude-table-data=*.request_limits",
                "--exclude-table-data=*.backup_prune_previews",
            ],
            os.environ | pg,
        )
    require(re.fullmatch(r"(?:docs-[0-9a-f]{32}|job-[0-9a-f]{64})", source))
    external_backup.main()


def save(env, run, tag, filename, *, data=None, source=None):
    cmd = [*RESTIC, "backup", "--json", "--tag", tag, "--tag", run, "--stdin-filename", filename]
    if source:
        public = [f"{k}={os.environ[k]}" for k in SOURCE_ENV if k in os.environ]
        cmd.extend(
            [
                "--stdin-from-command",
                "--",
                "env",
                "-i",
                *public,
                sys.executable,
                "-m",
                "backend.kube_backup",
                source,
            ]
        )
    else:
        require(data)
        cmd.append("--stdin")
    output = subprocess.check_output(cmd, env=env, input=data, stderr=subprocess.DEVNULL)
    summary = json.loads(output.splitlines()[-1])
    require(summary["message_type"] == "summary" and SNAPSHOT.fullmatch(summary["snapshot_id"]))
    require(summary["total_files_processed"] == 1 and summary["total_bytes_processed"] > 0)
    return summary["snapshot_id"]


def verify(env, database, config, data):
    # Decode the entire archive without executing SQL, streaming even large databases.
    with subprocess.Popen(
        [*RESTIC, "dump", database, "/" + DATABASE], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ) as stream:
        try:
            subprocess.run(
                ["pg_restore", "--exit-on-error", "--file=/dev/null"],
                env={"PATH": env["PATH"]},
                stdin=stream.stdout,
                stderr=subprocess.DEVNULL,
                check=True,
            )
        finally:
            stream.stdout.close()
        require(stream.wait() == 0)
    require(
        subprocess.check_output([*RESTIC, "dump", config, "/" + CONFIG], env=env, stderr=subprocess.DEVNULL)
        == data
    )


def mirror(env, run, conn):
    catalog = external_backup.sources(conn)
    saved, failed, disabled = {}, [], []
    for source, item in catalog.items():
        if not item["enabled"]:
            disabled.append(source)
            continue
        try:
            saved[source] = save(env, run, "usage-external", source + ".tar", source=source)
        except OSError, ValueError, KeyError, subprocess.SubprocessError:
            failed.append(source)
    stable = catalog == external_backup.sources(conn)
    index = {
        "version": 1,
        "sources": catalog,
        "snapshots": saved,
        "disabled": disabled,
        "failed": failed,
        "stable": stable,
    }
    snap = save(env, run, "usage-external-index", "usage-external.json", data=json.dumps(index).encode())
    print(
        f"External index {snap} saved={len(saved)} disabled={len(disabled)} failed={len(failed)} stable={stable}"
    )
    require(stable and not failed)


def run():
    env = destination(os.environ)
    external = os.environ.get("BACKUP_EXTERNAL", "false")
    require(external in ("true", "false"))
    require(os.environ.get("POSTGRES_PASSWORD_FILE") or os.environ.get("DATABASE_URL_FILE"))
    require(not os.environ.get("DATABASE_URL"))
    token = "run-" + uuid4().hex
    vault = os.environ["STORAGE_MASTER_KEY_FILE"]
    with db.connect(db.database_url(os.environ)) as conn:
        conn.execute("SET default_transaction_read_only TO on")
        # HA startup writes an authenticated marker. Never initialize a missing key from a backup job.
        require(conn.execute("SELECT 1 FROM b2_meta WHERE name='key'").fetchone())
        storage_config.Vault(vault).cipher(conn)
        data = configuration(storage_config.read_private(vault, 32, owner_only=True))
        print(f"Starting {token} database and configuration backup")
        database = save(env, token, "usage-postgresql", DATABASE, source=DATABASE)
        config = save(env, token, "usage-config", CONFIG, data=data)
        print(f"Reading back {token} from the repository")
        verify(env, database, config, data)
        print(f"Verified {token} database={database} config={config}")
        if external == "true":
            # A busy repository cannot block the independent database and configuration snapshots.
            if not db.acquire(conn, db.RECOVERY_LOCK):
                sys.exit("External backup deferred. Another recovery operation is running.")
            mirror(env, token, conn)


if __name__ == "__main__":
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        if len(sys.argv) == 1:
            run()
        else:
            emit(sys.argv[1])
    except Exception:  # noqa: BLE001  Keep subprocess, provider and database errors out of Pod logs.
        sys.exit("Recovery backup incomplete. Check repository, database, vault and source availability.")
