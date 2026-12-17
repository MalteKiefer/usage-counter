"""PostgreSQL storage. All application writes lock the generation row before validation."""

from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo


def database_url(env):
    if url := env.get("DATABASE_URL"):
        return url
    if file := env.get("DATABASE_URL_FILE"):
        return Path(file).read_text().strip()
    password = env.get("POSTGRES_PASSWORD")
    if file := env.get("POSTGRES_PASSWORD_FILE"):
        password = Path(file).read_text().strip()
    if not password:
        raise ValueError("Configure DATABASE_URL or POSTGRES_PASSWORD_FILE for PostgreSQL")
    return make_conninfo(
        host=env.get("POSTGRES_HOST", "db"),
        port=env.get("POSTGRES_PORT", "5432"),
        dbname=env.get("POSTGRES_DB", "usage"),
        user=env.get("POSTGRES_USER", "usage"),
        password=password,
    )


def rows(cursor):
    """Expose column labels for mapping rows while keeping positional SQL aggregates."""
    if not cursor.description:
        return tuple
    columns = {col.name: index for index, col in enumerate(cursor.description)}

    class Record(tuple):
        __slots__ = ()

        def keys(self):
            return columns.keys()

        def __getitem__(self, key):
            return super().__getitem__(columns[key] if isinstance(key, str) else key)

    return Record


class Connection(psycopg.Connection):
    request = None


def connect(dsn):
    db = Connection.connect(
        dsn,
        autocommit=True,
        row_factory=rows,
        connect_timeout=5,
        application_name="usage-counter",
        client_encoding="UTF8",
    )
    db.execute(
        "SET TIME ZONE 'UTC'; SET statement_timeout='30s'; SET lock_timeout='5s'; SET idle_in_transaction_session_timeout='60s'"
    )
    return db


def initialize(db):
    if db.info.server_version < 160000:
        raise ValueError("PostgreSQL 16 or newer required")
    with db.transaction():
        db.execute("SELECT pg_advisory_xact_lock(794641602501)")
        db.execute(Path(__file__).with_name("schema.sql").read_text())
        db.execute("INSERT INTO backup_state(id,generation) VALUES (1,%s) ON CONFLICT DO NOTHING", (str(uuid4()),))


def reset_sequences(db, minimum=None, *, ledger_only=False):
    """Restart identity sequences transactionally after importing explicit primary keys."""
    for name in (
        "objects",
        "meters",
        "readings",
        "refills",
        "tank_levels",
        "users",
        "reading_corrections",
        "access_audit",
    ):
        if ledger_only and name == "users":
            break
        table = sql.Identifier(name)
        maximum = db.execute(sql.SQL("SELECT COALESCE(max(id),0) FROM {}").format(table)).fetchone()[0]
        next_id = max(maximum, (minimum or {}).get(name, 0)) + 1
        db.execute(sql.SQL("ALTER TABLE {} ALTER COLUMN id RESTART WITH {}").format(table, sql.Literal(next_id)))
