"""Portable recovery archives. The legacy Restic object name stays /usage.db.
Only the legacy importer opens SQLite. A recovery file never supplies SQL.
"""

import argparse
import hashlib
import json
import logging
import os
import sqlite3
import stat
import tempfile
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql

from . import backup
from .core import ApiError
from .db import connect, database_url, initialize, reset_sequences

MAGIC = b"Usage Counter archive 1\n"
MAX_LEDGER = 128 * 1024**2
MAX_ARCHIVE = 1024**3
TABLES = {
    "users": "id issuer sub email name picture prefs",
    "settings": "key value",
    "object_access": "object_id user_id role",
    "disabled_accounts": "user_id",
    "access_audit": "id at actor_id action object_id subject_id old_role new_role ledger",
    "reading_corrections": "id reading_id object_id changed_at user_id old_value new_value old_note new_note",
    "refill_operations": "actor_id operation_id refill_id",
    "b2_status": "target last_success last_attempt action finished error",
    "backup_state": "id recovery recovered_at",
}
TABLES = {name: fields.split() for name, fields in TABLES.items()}


def _line(file, limit):
    line = file.readline(limit + 1)
    if not line.endswith(b"\n") or len(line) > limit:
        raise ValueError("Invalid archive length")
    return line


def _records(file, limit):
    checksum = hashlib.sha256()
    if _line(file, 100) != MAGIC:
        raise ValueError("Invalid archive version")
    raw = _line(file, limit + 1)
    checksum.update(raw)
    yield "ledger", raw[:-1]
    for name in TABLES:
        if _line(file, 64) != name.encode() + b"\n":
            raise ValueError("Unexpected archive section")
        checksum.update(name.encode() + b"\n")
        row_limit = min(MAX_ARCHIVE, 2 * MAX_LEDGER + 1024) if name == "backup_state" else MAX_LEDGER
        while True:
            line = _line(file, row_limit)
            checksum.update(line)
            if line == b"\n":
                break
            values = json.loads(line)
            if not isinstance(values, list) or len(values) != len(TABLES[name]):
                raise ValueError("Invalid row")
            yield name, values
    if _line(file, 65) != checksum.hexdigest().encode() + b"\n" or file.read(1):
        raise ValueError("Checksum mismatch")


def _archive(db, file, legacy=False):
    checksum = hashlib.sha256()
    file.write(MAGIC)

    def put(data):
        if file.tell() + len(data) + 66 > MAX_ARCHIVE:
            raise ValueError("Archive exceeds limit")
        file.write(data)
        checksum.update(data)

    put(backup.export_backup(db, MAX_LEDGER) + b"\n")
    for name, fields in TABLES.items():
        put(name.encode() + b"\n")
        if (
            not legacy
            or db.execute("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'", (name,)).fetchone()
        ):
            query = f"SELECT {','.join(fields)} FROM {name} ORDER BY 1"
            for row in backup.export_rows(db, query):
                put(backup.encode(list(row)) + b"\n")
        put(b"\n")
    file.write(checksum.hexdigest().encode() + b"\n")


def create_snapshot(dsn, directory):
    return export_archive(dsn, Path(directory) / "usage.db")


def export_archive(dsn, path):
    root = path.parent
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("Expected a private staging directory")
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as output:
        try:
            with connect(dsn) as db, backup.read_view(db):
                _archive(db, output)
            output.flush()
            os.fsync(output.fileno())
            output.seek(0)
            rows = _records(output, MAX_LEDGER)
            backup.parse_backup(json.loads(next(rows)[1]))
            for _ in rows:
                pass
            os.link(output.name, path)
        finally:
            Path(output.name).unlink(missing_ok=True)
    return path


@contextmanager
def _open(path):
    path = Path(path).absolute()
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_ARCHIVE:
            raise ValueError("Invalid recovery source")
        if file.peek(16)[:16] != b"SQLite format 3\x00":
            yield file
            return
        if any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
            raise ValueError("Use a consistent offline SQLite backup, never a live database")
        # Work only on verified self-contained SQLite snapshots from a trusted source.
        with tempfile.TemporaryDirectory() as work, tempfile.TemporaryFile() as temp:
            # SQLite opens by name. Copy from our checked descriptor to a private, immutable file.
            copy = Path(work) / "snapshot.db"
            with copy.open("xb") as target:
                remaining = info.st_size
                while remaining:
                    chunk = file.read(min(remaining, 1024**2))
                    if not chunk:
                        raise ValueError("Truncated snapshot")
                    target.write(chunk)
                    remaining -= len(chunk)
            if file.read(1) or os.fstat(file.fileno()).st_mtime_ns != info.st_mtime_ns:
                raise ValueError("Snapshot changed")
            with closing(sqlite3.connect(copy.as_uri() + "?mode=ro&immutable=1", uri=True)) as legacy:
                _convert_legacy(legacy, temp)
            temp.seek(0)
            yield temp


def _convert_legacy(legacy, temp):
    legacy.row_factory = sqlite3.Row
    legacy.execute("PRAGMA trusted_schema=OFF")
    # Older multi-property installations predate tariff and time zone columns.
    # Expose nullable columns through connection-local views, never alter the source.
    for table, additions in {
        "objects": {"time_zone": "NULL"},
        "meters": {
            "serial": "NULL",
            "tank_density": "NULL",
            "tank_unit": "'l'",
            "gas_tariff": "NULL",
            "utility_tariff": "NULL",
        },
        "refills": {"currency": "NULL"},
        "access_audit": {"ledger": "NULL"},
    }.items():
        fields = {row[1] for row in legacy.execute(f"PRAGMA main.table_info({table})")}
        missing = [f"{default} AS {name}" for name, default in additions.items() if name not in fields]
        if fields and missing:
            legacy.execute(f"CREATE TEMP VIEW {table} AS SELECT *,{','.join(missing)} FROM main.{table}")
    if not legacy.execute("PRAGMA main.table_info(contract_documents)").fetchone():
        legacy.execute(
            "CREATE TEMP VIEW contract_documents(meter_id,uploaded_at,pdf) AS SELECT NULL,NULL,NULL WHERE 0"
        )
    legacy.execute("PRAGMA query_only=ON")
    if (
        legacy.execute("PRAGMA integrity_check").fetchone()[0] != "ok"
        or legacy.execute("PRAGMA foreign_key_check").fetchone()
    ):
        raise ValueError("SQLite integrity check failed")
    _archive(legacy, temp, legacy=True)


def ledger(path, limit):
    with _open(path) as file:
        rows = _records(file, limit)
        _, raw = next(rows)
        for _ in rows:
            pass
        backup.parse_backup(json.loads(raw))
        return raw


def import_archive(dsn, path, apply=False):
    """Apply in one transaction on an empty installation. A dry run always rolls back."""
    with _open(path) as file, connect(dsn) as db:
        records = _records(file, MAX_LEDGER)
        _, raw = next(records)
        data = backup.parse_backup(json.loads(raw))
        if db.info.server_version < 160000:
            raise ValueError("PostgreSQL 16 or newer required")
        if apply:
            initialize(db)
        db.execute("BEGIN")
        try:
            if not apply:
                db.execute("SELECT pg_advisory_xact_lock(794641602501)")
                db.execute(Path(__file__).with_name("schema.sql").read_text())
                db.execute(
                    "INSERT INTO backup_state(id,generation) VALUES (1,%s) ON CONFLICT DO NOTHING", (str(uuid4()),)
                )
            db.execute("SELECT generation FROM backup_state WHERE id=1 FOR UPDATE")
            with db.cursor() as cursor:
                for name in (
                    *backup.COLUMNS,
                    *TABLES,
                    "api_tokens",
                    "contract_documents",
                    "documents",
                    "storage_targets",
                    "b2_meta",
                    "b2_accounts",
                    "b2_buckets",
                    "b2_jobs",
                    "backup_prune_previews",
                    "request_limits",
                    "installation_import",
                    "sessions",
                    "login_states",
                ):
                    if name == "backup_state":
                        if db.execute("SELECT 1 FROM backup_state WHERE recovery IS NOT NULL").fetchone():
                            raise ValueError("Target contains a recovery copy")
                    elif db.execute(sql.SQL("SELECT 1 FROM {} LIMIT 1").format(sql.Identifier(name))).fetchone():
                        raise ValueError("Target must be empty")
                backup.replace_rows(db, cursor, data)
                counts = {key: len(rows) for key, rows in data.items()}
                inserts = {
                    name: sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
                        sql.Identifier(name),
                        sql.SQL(",").join(map(sql.Identifier, fields)),
                        sql.SQL(",").join(sql.Placeholder() for _ in fields),
                    )
                    for name, fields in TABLES.items()
                }
                for name, values in records:
                    if name == "backup_state":
                        if values[0] != 1 or counts.get(name):
                            raise ValueError("Invalid recovery metadata")
                        db.execute("UPDATE backup_state SET recovery=%s,recovered_at=%s WHERE id=1", values[1:])
                    else:
                        cursor.execute(inserts[name], values)
                    counts[name] = counts.get(name, 0) + 1
                db.execute("SET CONSTRAINTS ALL IMMEDIATE")
                reset_sequences(db)
                db.execute("UPDATE backup_state SET generation=%s WHERE id=1", (str(uuid4()),))
                db.execute("INSERT INTO installation_import DEFAULT VALUES")
            if apply:
                db.commit()
            else:
                db.rollback()
            return counts
        except BaseException:
            db.rollback()
            raise


def migrate_legacy(db, dsn, source):
    if not source or db.execute("SELECT 1 FROM installation_import").fetchone():
        return
    path = Path(source)
    if not path.is_absolute():
        raise ValueError("LEGACY_SQLITE_PATH must be absolute")
    try:
        path.lstat()
    except FileNotFoundError:
        return
    try:
        counts = import_archive(dsn, path, apply=True)
    except ValueError, TypeError, KeyError, OSError, psycopg.Error, sqlite3.Error, backup.Problem, ApiError:
        raise RuntimeError(
            "Legacy import rejected. Stop the old app, provide a standalone 4.3 SQLite snapshot without WAL or journal files and check that PostgreSQL is empty."
        ) from None
    logging.getLogger(__name__).info("installation.import_complete %s", counts)


def main():
    parser = argparse.ArgumentParser(
        description="Preview or import a trusted 4.3 SQLite snapshot or a PostgreSQL archive into an empty installation"
    )
    parser.add_argument("source", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--export", action="store_true", help="Save an offline archive into a private directory")
    mode.add_argument("--apply", action="store_true", help="Commit the verified import")
    args = parser.parse_args()
    try:
        if args.export:
            export_archive(database_url(os.environ), args.source)
            return
        counts = import_archive(database_url(os.environ), args.source, args.apply)
        print(json.dumps({"applied": args.apply, "counts": counts}))
    except (
        ValueError,
        TypeError,
        KeyError,
        OSError,
        psycopg.Error,
        sqlite3.Error,
        backup.Problem,
        ApiError,
    ) as error:
        parser.exit(
            1, f"Recovery rejected ({type(error).__name__}). Check the source, permissions and empty target.\n"
        )


if __name__ == "__main__":
    main()
