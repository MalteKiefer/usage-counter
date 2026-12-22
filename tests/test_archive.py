"""Synthetic 4.3 offline snapshot through both PostgreSQL installation and archive recovery."""

import json
import sqlite3
from contextlib import closing
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo

from backend import archive, backup
from backend.core import generation
from backend.db import connect, initialize

PDF = b"%PDF-1.7\nSynthetic contract\n%%EOF\n"
RECOVERY = {
    "format": "usage-counter-backup",
    "version": 5,
    "exportedAt": "2025-01-03T10:00:00.000Z",
    "data": {
        "objects": [{"id": 1, "name": "Earlier home", "time_zone": None}],
        "meters": [],
        "readings": [],
        "refills": [],
        "tank_levels": [],
        "contract_documents": [],
    },
}


@pytest.fixture
def legacy(tmp_path):
    path = tmp_path / "v4.3.db"
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
            PRAGMA foreign_keys=ON;
            CREATE TABLE objects(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT,time_zone TEXT);
            CREATE TABLE meters(id INTEGER PRIMARY KEY AUTOINCREMENT,object_id REFERENCES objects,
                kind TEXT,name TEXT,sub_of REFERENCES meters,serial TEXT,tank_size REAL,tank_unit TEXT,
                tank_density REAL,gas_tariff TEXT,utility_tariff TEXT);
            CREATE TABLE readings(id INTEGER PRIMARY KEY AUTOINCREMENT,meter_id REFERENCES meters,
                read_at TEXT,meter REAL,tank_level REAL,note TEXT);
            CREATE TABLE tank_levels(id INTEGER PRIMARY KEY AUTOINCREMENT,meter_id REFERENCES meters,
                read_at TEXT,level REAL,note TEXT);
            CREATE TABLE refills(id INTEGER PRIMARY KEY AUTOINCREMENT,meter_id REFERENCES meters,
                filled_at TEXT,meter REAL,liters REAL,total_eur REAL,currency TEXT,level_after REAL,note TEXT);
            CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT,issuer TEXT,sub TEXT,email TEXT,
                name TEXT,picture TEXT,prefs TEXT);
            CREATE TABLE object_access(object_id REFERENCES objects,user_id REFERENCES users,role TEXT);
            CREATE TABLE disabled_accounts(user_id REFERENCES users);
            CREATE TABLE settings(key TEXT,value REAL);
            CREATE TABLE access_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,actor_id INTEGER,action TEXT,
                object_id INTEGER,subject_id INTEGER,old_role TEXT,new_role TEXT,ledger TEXT);
            CREATE TABLE reading_corrections(id INTEGER PRIMARY KEY,reading_id INTEGER,object_id INTEGER,
                changed_at INTEGER,user_id INTEGER,old_value REAL,new_value REAL,old_note TEXT,new_note TEXT);
            CREATE TABLE refill_operations(actor_id INTEGER,operation_id TEXT,refill_id REFERENCES refills);
            CREATE TABLE b2_status(target TEXT,last_success INTEGER,last_attempt INTEGER,action TEXT,
                finished INTEGER,error TEXT);
            CREATE TABLE backup_state(id INTEGER PRIMARY KEY,generation TEXT,recovery TEXT,recovered_at TEXT);
            CREATE TABLE contract_documents(meter_id REFERENCES meters,uploaded_at TEXT,pdf BLOB);
            CREATE TABLE sessions(token_hash TEXT);
            CREATE TABLE login_states(state TEXT);
            INSERT INTO sessions VALUES('session-placeholder');
            INSERT INTO login_states VALUES('state-placeholder');
            INSERT INTO objects VALUES(9,'Haus','Europe/Berlin');
            INSERT INTO meters VALUES(20,9,'water','Wasser',NULL,'SN 1',NULL,'l',NULL,NULL,
                '{"annualBasePrice":30,"pricePerUnit":2.7,"wastewaterPricePerM3":1.8,"wastewaterAnnualBasePrice":0,"validFrom":"2024-01-01"}');
            INSERT INTO meters VALUES(21,9,'water','Garten',20,NULL,NULL,'l',NULL,NULL,NULL);
            INSERT INTO meters VALUES(22,9,'gas','Tank',NULL,NULL,1500,'kg',0.55,NULL,NULL);
            INSERT INTO readings VALUES(30,20,'2025-01-01T10:00',720.14,NULL,'corrected');
            INSERT INTO readings VALUES(31,22,'2025-01-01T10:00Z',111,500,'');
            INSERT INTO refills VALUES(40,22,'2025-01-02T10:00Z',112,600,300,'CHF',1100,'Delivery');
            INSERT INTO tank_levels VALUES(50,22,'2025-01-03T10:00Z',1099,'Gauge');
            INSERT INTO users VALUES(60,'fixture','first','one@example.org','One',NULL,'{"locale":"de"}');
            INSERT INTO users VALUES(61,'fixture','other','two@example.org','Two',NULL,'{}');
            INSERT INTO object_access VALUES(9,60,'manager');
            INSERT INTO disabled_accounts VALUES(61);
            INSERT INTO settings VALUES('tank_size',1500);
            INSERT INTO access_audit VALUES(70,1700000000000,60,'grant',9,60,NULL,'manager','old');
            INSERT INTO reading_corrections VALUES(80,30,9,1700000000100,60,720140,720.14,'old','corrected');
            INSERT INTO refill_operations VALUES(60,'053e8f74-c050-4efb-99d5-10d373fa12e0',40);
            INSERT INTO b2_status VALUES('main',1700000000000,1700000000000,'backup',1700000000001,NULL);
        """)
        db.execute("INSERT INTO contract_documents VALUES(20,'2025-01-03T10:00:00.000Z',?)", (PDF,))
        db.execute(
            "INSERT INTO backup_state VALUES(1,'old-generation',?,?)",
            (json.dumps(RECOVERY), RECOVERY["exportedAt"]),
        )
        db.commit()
    return path


@pytest.fixture
def other_schema(pg_env):
    dsn = pg_env["DATABASE_URL"]
    schema = "test_restore_" + uuid4().hex
    with psycopg.connect(dsn, autocommit=True) as db:
        db.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            yield make_conninfo(dsn, options="-c search_path=" + schema)
        finally:
            db.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def assert_recovered(db, expected):
    assert json.loads(backup.export_backup(db, archive.MAX_LEDGER))["data"] == expected
    assert db.execute("SELECT pdf FROM contract_documents").fetchone()[0] == PDF
    assert db.execute("SELECT id,name FROM users ORDER BY id").fetchall() == [(60, "One"), (61, "Two")]
    assert db.execute("SELECT object_id,user_id,role FROM object_access").fetchall() == [(9, 60, "manager")]
    assert db.execute("SELECT user_id FROM disabled_accounts").fetchall() == [(61,)]
    assert db.execute("SELECT actor_id,subject_id,new_role FROM access_audit").fetchall() == [(60, 60, "manager")]
    assert db.execute(
        "SELECT reading_id,user_id,old_value,new_value,old_note,new_note FROM reading_corrections"
    ).fetchall() == [(30, 60, 720140, 720.14, "old", "corrected")]
    assert db.execute("SELECT actor_id,refill_id FROM refill_operations").fetchall() == [(60, 40)]
    assert db.execute("SELECT target,last_success FROM b2_status").fetchall() == [("main", 1700000000000)]
    previous, at = db.execute("SELECT recovery,recovered_at FROM backup_state").fetchone()
    assert json.loads(previous) == RECOVERY and at == RECOVERY["exportedAt"]
    assert backup.parse_backup(json.loads(previous))["objects"][0]["name"] == "Earlier home"
    for table in ("sessions", "login_states", "api_tokens"):
        assert not db.execute(sql.SQL("SELECT 1 FROM {}").format(sql.Identifier(table))).fetchone()
    assert generation(db) != "old-generation"


def test_preview_rolls_back_installation_and_restores_archive_to_new_schema(
    pg_env, legacy, other_schema, tmp_path
):
    dsn = pg_env["DATABASE_URL"]
    original = legacy.read_bytes()
    expected = json.loads(archive.ledger(legacy, archive.MAX_LEDGER))["data"]
    assert expected["meters"][0]["utilityTariff"]["wastewaterPricePerM3"] == 1.8
    with connect(dsn) as db:
        initialize(db)
        initial = generation(db)
        preview = archive.import_archive(dsn, legacy)
        assert preview["readings"] == 2 and preview["users"] == 2 and preview["object_access"] == 1
        assert generation(db) == initial
        for table in (
            "objects",
            "readings",
            "users",
            "object_access",
            "reading_corrections",
            "contract_documents",
        ):
            assert db.execute(sql.SQL("SELECT count(*) FROM {}").format(sql.Identifier(table))).fetchone()[0] == 0
        assert db.execute("SELECT recovery FROM backup_state").fetchone()[0] is None
        assert archive.import_archive(dsn, legacy, apply=True) == preview
        assert legacy.read_bytes() == original
        installed = generation(db)
        assert installed != initial
        with pytest.raises(ValueError):
            archive.import_archive(dsn, legacy, apply=True)
        assert_recovered(db, expected)
        directory = tmp_path / "staging"
        directory.mkdir(mode=0o700)
        snapshot = archive.create_snapshot(dsn, directory)
        assert snapshot.stat().st_mode & 0o777 == 0o600
        assert snapshot.read_bytes().startswith(archive.MAGIC)
        assert json.loads(archive.ledger(snapshot, archive.MAX_LEDGER))["data"] == expected
    assert archive.import_archive(other_schema, snapshot, apply=True) == preview
    with connect(other_schema) as db:
        assert_recovered(db, expected)
        assert generation(db) != installed
        for table, maximum in {
            "objects": 9,
            "meters": 22,
            "readings": 31,
            "refills": 40,
            "tank_levels": 50,
            "users": 61,
            "access_audit": 70,
            "reading_corrections": 80,
        }.items():
            assert (
                db.execute("SELECT nextval(pg_get_serial_sequence(%s,'id'))", (table,)).fetchone()[0]
                == maximum + 1
            )


def test_checksum_failure_cannot_partially_replace_tables(pg_env, legacy, other_schema, tmp_path):
    dsn = pg_env["DATABASE_URL"]
    archive.import_archive(dsn, legacy, apply=True)
    directory = tmp_path / "staging"
    directory.mkdir(mode=0o700)
    path = archive.create_snapshot(dsn, directory)
    content = path.read_bytes()
    assert b"one@example.org" in content
    path.write_bytes(content.replace(b"one@example.org", b"new@example.org"))
    with pytest.raises(ValueError, match="Checksum"):
        archive.ledger(path, archive.MAX_LEDGER)
    with pytest.raises(ValueError, match="Checksum"):
        archive.import_archive(other_schema, path, apply=True)
    with connect(other_schema) as db:
        assert db.execute("SELECT count(*) FROM users").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM objects").fetchone()[0] == 0
        assert db.execute("SELECT recovery FROM backup_state").fetchone()[0] is None


def test_legacy_import_requires_consistent_standalone_snapshot(pg_env, legacy):
    legacy.with_name(legacy.name + "-wal").touch()
    with pytest.raises(ValueError, match="offline"):
        archive.import_archive(pg_env["DATABASE_URL"], legacy, apply=True)


def test_startup_imports_only_once_and_preserves_updates(pg_env, legacy):
    from backend.main import create_app

    env = {**pg_env, "LEGACY_SQLITE_PATH": str(legacy)}
    before = legacy.read_bytes()
    create_app(env)
    with connect(env["DATABASE_URL"]) as db:
        assert db.execute("SELECT count(*) FROM readings").fetchone()[0] == 2
        db.execute("UPDATE objects SET name='Updated'")
        installed = generation(db)
        create_app(env)
        assert generation(db) == installed
        assert db.execute("SELECT name FROM objects").fetchall() == [("Updated",)]
    assert legacy.read_bytes() == before


def test_startup_cannot_overwrite_existing_postgres(pg_env, legacy):
    from backend.main import create_app

    create_app(pg_env)
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("INSERT INTO objects (name) VALUES ('Existing')")
        with pytest.raises(RuntimeError, match="Legacy import rejected"):
            create_app({**pg_env, "LEGACY_SQLITE_PATH": str(legacy)})
        assert db.execute("SELECT name FROM objects").fetchall() == [("Existing",)]


def test_legacy_columns_can_be_absent_and_source_remains_unchanged(pg_env, legacy):
    with closing(sqlite3.connect(legacy)) as db:
        db.executescript("""
            DROP TABLE contract_documents;
            ALTER TABLE objects DROP COLUMN time_zone;
            ALTER TABLE meters DROP COLUMN utility_tariff;
            ALTER TABLE meters DROP COLUMN gas_tariff;
            ALTER TABLE refills DROP COLUMN currency;
            ALTER TABLE access_audit DROP COLUMN ledger;
        """)
    before = legacy.read_bytes()
    counts = archive.import_archive(pg_env["DATABASE_URL"], legacy, apply=True)
    assert counts["contract_documents"] == 0 and counts["readings"] == 2
    with connect(pg_env["DATABASE_URL"]) as db:
        assert db.execute("SELECT time_zone FROM objects").fetchall() == [(None,)]
        assert db.execute("SELECT currency FROM refills").fetchall() == [(None,)]
        assert db.execute("SELECT ledger FROM access_audit").fetchall() == [(None,)]
    assert legacy.read_bytes() == before


def test_dry_run_rolls_back_fresh_schema_and_checks_b2_tables(pg_env, legacy, other_schema):
    preview = archive.import_archive(other_schema, legacy, apply=False)
    assert preview["readings"] == 2
    with connect(other_schema) as db:
        assert db.execute("SELECT to_regclass('objects')").fetchone()[0] is None
    with connect(pg_env["DATABASE_URL"]) as db:
        from backend.db import initialize

        initialize(db)
        db.execute("INSERT INTO b2_meta VALUES ('key', %s)", (b"marker",))
    with pytest.raises(ValueError, match="empty"):
        archive.import_archive(pg_env["DATABASE_URL"], legacy, apply=True)


def test_archive_roundtrips_double_escaped_recovery_payload(pg_env, legacy, tmp_path, monkeypatch):
    dsn = pg_env["DATABASE_URL"]
    archive.import_archive(dsn, legacy, apply=True)
    with connect(dsn) as db:
        escaped_heavy = json.dumps({"note": '"' * 3000})
        db.execute("UPDATE backup_state SET recovery=%s WHERE id=1", (escaped_heavy,))
    monkeypatch.setattr(archive, "MAX_LEDGER", len(escaped_heavy) + 500)
    directory = tmp_path / "staging"
    directory.mkdir(mode=0o700)
    snapshot = archive.create_snapshot(dsn, directory)
    assert snapshot.exists()
