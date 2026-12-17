"""Upgrade old direct jobs entirely offline, including the external backup inventory."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import psycopg
import pytest

from backend import backup_jobs, db
from backend import storage_config as config
from backend.core import transaction
from backend.main import create_app
from backend.storage_config import StorageError
from scripts import external_backup

BUCKET = "synthetic-bucket"
REGION = "us-west-004"
PASSWORD = "synthetic-repository-password"


@pytest.fixture
def legacy(pg_env, tmp_path):
    with db.connect(pg_env["DATABASE_URL"]) as connection:
        db.initialize(connection)
        # Version 5.4 accepted either a direct bucket or a shared destination.
        connection.execute("ALTER TABLE b2_jobs ALTER COLUMN storage_id DROP NOT NULL")
        vault = config.Vault(str(tmp_path / "usage.b2.key"))
        yield connection, vault, bucket(connection, vault)


def bucket(conn, vault):
    account = config.add_account(conn, vault, "Private account", REGION, ("test-id", "test-key"), None)
    return config.add_bucket(conn, account, BUCKET, "Private label")


def destination(conn, vault, bucket_id, name, prefix, enabled=True):
    storage_id = uuid4().hex
    settings = {"bucketId": bucket_id, "prefix": prefix}
    sealed = vault.seal(conn, f"document-target:{storage_id}:b2", settings)
    conn.execute(
        "INSERT INTO storage_targets VALUES(%s,%s,'b2',%s,%s,%s,%s)",
        (storage_id, name, bucket_id, prefix, sealed, enabled),
    )
    return storage_id


def direct(conn, vault, bucket_id, job_id, prefix):
    sealed = vault.seal(conn, "job:" + job_id, PASSWORD)
    conn.execute(
        """INSERT INTO b2_jobs(id,bucket_id,prefix,password,interval_hours,keep_last,keep_daily,keep_weekly,
                              keep_monthly,auto_prune) VALUES (%s,%s,%s,%s,24,5,4,3,2,true)""",
        (job_id, bucket_id, prefix, sealed),
    )
    labels = json.dumps([job_id, REGION, BUCKET, prefix], separators=(",", ":"))
    return hashlib.sha256(labels.encode()).hexdigest()


def test_direct_job_reuses_target_and_keeps_snapshot_history(legacy, pg_env):
    conn, vault, bucket_id = legacy
    storage_id = destination(conn, vault, bucket_id, "House", "docs")
    shared = {"id": "weekly", "prefix": "week", "storageId": storage_id, "password": PASSWORD}
    config.save_job(conn, vault, shared)
    weekly = config.jobs(conn)[0]
    key = direct(conn, vault, bucket_id, "daily", "old/repository")
    conn.execute("INSERT INTO b2_status VALUES (%s,123,123,'backup',124,'B2_LOCKED')", (key,))
    create_app(pg_env)
    daily, unchanged = config.jobs(conn)
    assert unchanged == weekly
    assert daily["storageId"] == storage_id and daily["storageName"] == "House"
    assert daily["prefix"] == "old/repository" and daily["keepLast"] == 5 and daily["autoPrune"]
    assert vault.password(conn, "daily") == PASSWORD
    assert config.target(daily) == key and "job-" + key in external_backup.sources(conn)
    status = backup_jobs.Service(None, None, 0, vault).status(conn)[0]
    assert status["lastError"] == "repository.locked"
    assert status["lastSuccess"] == 123 and status["nextRun"] == 123 + 24 * backup_jobs.HOUR
    create_app(pg_env)
    assert config.jobs(conn) == [daily, weekly]
    with pytest.raises(psycopg.errors.NotNullViolation):
        direct(conn, vault, bucket_id, "another", "different")
    with pytest.raises(StorageError):
        config.save_job(conn, vault, {**shared, "id": "other", "prefix": "new", "bucketId": bucket_id})


def test_competing_startups_attach_one_shared_destination(legacy, pg_env):
    conn, vault, bucket_id = legacy
    direct(conn, vault, bucket_id, "legacy", "archives")
    with ThreadPoolExecutor(max_workers=2) as workers:
        list(workers.map(create_app, [pg_env, pg_env]))
    (job,) = config.jobs(conn)
    assert conn.execute("SELECT id FROM storage_targets").fetchall() == [(job["storageId"],)]


@pytest.mark.parametrize("ambiguous", [False, True])
def test_migration_reserves_alias_folders_and_never_switches_accounts(legacy, ambiguous):
    conn, vault, bucket_id = legacy
    direct(conn, vault, bucket_id, "daily", "USAGE-documents/month")
    direct(conn, vault, bucket_id, "weekly", "weekly")
    alias = bucket(conn, vault)
    destination(conn, vault, alias, "storage 1", "usage-documents-2")
    paused = destination(conn, vault, bucket_id, "Paused", "usage-documents-3/doc", enabled=False)
    if ambiguous:
        destination(conn, vault, bucket_id, "Office", "office")
        destination(conn, vault, bucket_id, "House", "house")
    with transaction(conn):
        config.migrate_jobs(conn, vault)
    daily, weekly = config.jobs(conn)
    assert daily["storageId"] == weekly["storageId"] and daily["enabled"]
    target = conn.execute("SELECT * FROM storage_targets WHERE id=%s", (daily["storageId"],)).fetchone()
    assert target["name"] == "Storage 2" and target["bucket_id"] == bucket_id
    assert vault.storage(conn, target) == {"bucketId": bucket_id, "prefix": "usage-documents-4"}
    assert not conn.execute("SELECT enabled FROM storage_targets WHERE id=%s", (paused,)).fetchone()[0]


def test_migration_rejects_unsafe_existing_paths_without_overwriting_data(legacy):
    conn, vault, bucket_id = legacy
    direct(conn, vault, bucket_id, "daily", "old/repository")
    destination(conn, vault, bucket_id, "Office", "OLD")
    with pytest.raises(StorageError, match="storage.overlap"), transaction(conn):
        config.migrate_jobs(conn, vault)
    assert conn.execute("SELECT bucket_id,storage_id FROM b2_jobs").fetchone() == (bucket_id, None)


def test_file_import_reserves_later_jobs_before_assigning_folders(legacy, tmp_path):
    conn, vault, _ = legacy
    job = {"tenant": "Example", "region": REGION, "bucket": BUCKET, "prefix": "daily", "id": "daily"}
    for field, value in zip(config.LEGACY_FILES, ("synthetic", "other", PASSWORD), strict=True):
        file = tmp_path / field
        file.write_text(value)
        job[field] = str(file)
    path = tmp_path / "jobs.json"
    path.write_text(json.dumps([job, {**job, "prefix": "usage-documents/history", "id": "weekly"}]))
    with transaction(conn):
        config.migrate_jobs(conn, vault)
        config.import_legacy(conn, vault, str(path))
    daily, weekly = config.jobs(conn)
    assert daily["storageId"] == weekly["storageId"]
    assert conn.execute("SELECT prefix FROM storage_targets").fetchall() == [("usage-documents-2",)]


def test_storage_vault_preserves_default_and_custom_paths(tmp_path):
    default = str(tmp_path / "usage.b2.key")
    path = str(tmp_path / "custom.key")
    assert config.vault_path({}, tmp_path) == default
    assert config.vault_path({"B2_MASTER_KEY_FILE": path}, tmp_path) == path
    assert config.vault_path({"STORAGE_MASTER_KEY_FILE": path}, tmp_path) == path
    with pytest.raises(ValueError, match="Conflicting"):
        config.vault_path({"B2_MASTER_KEY_FILE": path, "STORAGE_MASTER_KEY_FILE": default}, tmp_path)
    with pytest.raises(ValueError, match="absolute"):
        config.vault_path({"STORAGE_MASTER_KEY_FILE": "relative"}, tmp_path)
