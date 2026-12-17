"""Never drop or truncate a developer's tables. Every test owns a fresh private schema."""

import os
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo


@pytest.fixture
def pg_env(tmp_path):
    dsn = os.environ.get("TEST_DATABASE_URL")
    if not dsn:
        pytest.fail("Set TEST_DATABASE_URL to an isolated PostgreSQL test database")
    schema = "test_" + uuid4().hex
    with psycopg.connect(dsn, autocommit=True) as db:
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            yield {
                "DATABASE_URL": make_conninfo(dsn, options="-c search_path=" + schema),
                "DATA_DIR": str(tmp_path),
                "TESTING": "true",
            }
        finally:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
