"""Exercise the API on a disposable PostgreSQL schema. No live Backblaze credentials or network."""

import json
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend import auth, b2_provider, backup_jobs, storage_admin, storage_config
from backend.core import generation, now_ms
from backend.db import RECOVERY_LOCK, acquire, connect
from backend.main import create_app
from backend.storage_config import StorageError

ROOT = "/api/admin/storage"
ADMIN = "admin@example.test"
ACCOUNT = {"name": "Office", "keyId": "test-key-id", "applicationKey": "synthetic-application-key"}
PASSWORD = "synthetic-repository-password"


def test_bucket_names_reject_four_numeric_labels():
    for name in ("192.0.2.1", "001.002.003.004", "999.1.1.1", "0" * 57 + ".0.0.0"):
        assert not storage_config.valid_bucket(name)
    for name in ("archive.1.2.3", "12.34.56", "1.2.3.4.5", "0" * 63):
        assert storage_config.valid_bucket(name)
    assert not storage_config.valid_bucket("0" * 64)
    assert not storage_config.valid_bucket("archive..data")


def signed_env(env):
    return {
        **env,
        "OIDC_ENABLED": "true",
        "OIDC_ISSUER_URL": "https://login.example.test",
        "OIDC_REDIRECT_URL": "http://localhost/auth/callback",
        "OIDC_CLIENT_ID": "test",
        "OIDC_CLIENT_SECRET": "offline",
        "OIDC_ALLOWED_EMAILS": ADMIN + ",user@example.test",
        "AUTH_ADMIN_EMAILS": ADMIN,
    }


@pytest.fixture
def api(pg_env, monkeypatch):
    app = create_app(signed_env(pg_env))
    account_id = "provider-account"
    bucket = {"accountId": account_id, "bucketType": "allPrivate", "bucketName": "existing-bucket"}
    calls = []

    def offline(url, *, auth=None, token=None, body=None):
        calls.append(url.rsplit("/", 1)[-1])
        if url == "https://api.backblazeb2.com/b2api/v4/b2_authorize_account":
            assert auth[0] and auth[1]
            return {
                "apiInfo": {
                    "storageApi": {
                        "apiUrl": "https://api005.backblazeb2.com",
                        "s3ApiUrl": "https://s3.us-east-005.backblazeb2.com",
                    }
                },
                "accountId": account_id,
                "authorizationToken": "synthetic-secret-token",
            }
        assert token == "synthetic-secret-token" and body["accountId"] == account_id
        if url == "https://api005.backblazeb2.com/b2api/v4/b2_list_buckets":
            assert body["bucketTypes"] == ["allPrivate"]
            return {"buckets": [bucket, {**bucket, "bucketName": "public-storage", "bucketType": "allPublic"}]}
        assert url == "https://api005.backblazeb2.com/b2api/v4/b2_create_bucket"
        assert body["bucketType"] == "allPrivate"
        return body

    monkeypatch.setattr(b2_provider, "_call", offline)
    client = TestClient(app, base_url="http://localhost")
    settings = app.state.config.auth
    with closing(connect(pg_env["DATABASE_URL"])) as db:
        for index, email in enumerate((ADMIN, "user@example.test"), start=1):
            db.execute(
                "INSERT INTO users (id,issuer,sub,email,name) VALUES (%s,%s,%s,%s,'Test')",
                (index, settings.issuer, email, email),
            )
            db.execute(
                "INSERT INTO sessions VALUES (%s,%s,%s)",
                (auth.session_hash(settings, email), index, now_ms() + 1800_000),
            )
        client.cookies.set(settings.cookie_name, ADMIN)
        client.headers.update({"Origin": "http://localhost", "X-Data-Generation": generation(db)})
        yield client, db, calls
        client.close()


def create_entries(client, name="house", interval=0):
    account = client.post(ROOT + "/accounts", json=ACCOUNT)
    assert account.status_code == 200, account.text
    account_id = account.json()["id"]
    bucket = client.post(ROOT + "/buckets", json={"name": "existing-bucket", "accountId": account_id})
    assert bucket.status_code == 200, bucket.text
    bucket_id = bucket.json()["id"]
    target = (
        client.post(ROOT, json={"name": "Office", "provider": "b2", "config": {"bucketId": bucket_id}})
        .raise_for_status()
        .json()
    )
    job = {"id": name, "storageId": target["id"], "prefix": name, "password": PASSWORD, "intervalHours": interval}
    saved = client.post(ROOT + "/jobs", json=job)
    assert saved.status_code == 200, saved.text
    return account_id, bucket_id, job


def test_private_bucket_and_local_crud(api, tmp_path, caplog):
    client, db, calls = api
    assert client.get(ROOT).json()["accounts"] == []
    account_id, bucket_id, job = create_entries(client)
    account_url = ROOT + "/accounts/" + account_id
    bucket_url = ROOT + "/buckets/" + bucket_id
    assert client.get(account_url + "/buckets").json() == {"buckets": ["existing-bucket"]}
    assert client.post(account_url + "/test").status_code == 200
    assert client.post(bucket_url + "/test").status_code == 200
    assert client.put(account_url, json={"name": "Renamed"}).status_code == 200
    assert client.put(bucket_url, json={"label": "Archive"}).status_code == 200
    assert client.put(ROOT + "/jobs/house", json={"keepLast": 9, "autoPrune": True}).status_code == 200
    assert client.post(ROOT + "/jobs", json={**job, "id": "second", "prefix": "house/repo"}).status_code == 409
    status = client.get(ROOT + "/jobs")
    assert status.status_code == 200
    entry = status.json()["jobs"][0]
    settings = client.get(ROOT).json()
    assert settings["buckets"][0]["label"] == "Archive" and settings["accounts"][0]["name"] == "Renamed"
    assert entry["storageName"] == "Office" and entry["storageId"] == job["storageId"]
    assert entry["provider"] == "b2"
    assert not entry.keys() & {"bucketId", "accountId", "tenant", "region", "bucket", "bucketLabel"}
    assert not status.json().keys() & {"accounts", "buckets"}
    assert "existing-bucket" not in status.text and "Renamed" not in status.text
    assert entry["autoPrune"] and entry["keepLast"] == 9 and entry["nextRun"] is None
    keyfile = tmp_path / "usage.b2.key"
    assert keyfile.stat().st_mode & 0o777 == 0o600 and len(keyfile.read_bytes()) == 32
    encrypted = db.execute("SELECT credentials FROM b2_accounts").fetchone()[0]
    encrypted += db.execute("SELECT password FROM b2_jobs").fetchone()[0]
    for secret in (ACCOUNT["keyId"], ACCOUNT["applicationKey"], PASSWORD, "synthetic-secret-token"):
        assert secret.encode() not in encrypted
        assert secret not in status.text + caplog.text
    assert client.delete(bucket_url).status_code == 409
    assert client.delete(account_url).status_code == 409
    before = len(calls)
    target_url = ROOT + "/" + job["storageId"]
    assert client.delete(target_url).status_code == 409
    for endpoint in (ROOT + "/jobs/house", target_url, bucket_url, account_url):
        assert client.delete(endpoint).status_code == 200
    assert len(calls) == before
    assert client.get(ROOT + "/jobs").json()["jobs"] == []


def test_only_named_administrators_can_manage_backups(api, pg_env):
    client, _, calls = api
    name = client.app.state.config.auth.cookie_name
    client.cookies.set(name, "user@example.test")
    assert client.get(ROOT).status_code == 403
    assert client.post(ROOT + "/accounts", json=ACCOUNT).status_code == 403
    assert not calls
    client.cookies.clear()
    assert client.get(ROOT).status_code == 401
    local = TestClient(create_app(pg_env), base_url="http://localhost")
    assert local.get(ROOT).status_code == 403


def test_bucket_creation_requires_explicit_confirmation_and_private_access(api):
    client, _, calls = api
    account_id = client.post(ROOT + "/accounts", json=ACCOUNT).json()["id"]
    values = {"accountId": account_id, "mode": "create", "name": "example-bucket"}
    assert client.post(ROOT + "/buckets", json=values).status_code == 422
    assert "b2_create_bucket" not in calls
    assert client.post(ROOT + "/buckets", json={**values, "confirm": "create"}).status_code == 200
    assert calls.count("b2_create_bucket") == 1
    assert (
        client.post(ROOT + "/buckets", json={"accountId": account_id, "name": "public-storage"}).status_code == 422
    )
    assert client.post(ROOT + "/buckets", json={**values, "name": "https://example.test"}).status_code == 422


def test_job_validation_master_key_and_password_protection(api, tmp_path):
    client, db, _ = api
    account_id, _, job = create_entries(client)
    for patch in (
        {"password": "short"},
        {"password": ACCOUNT["applicationKey"]},
        {"prefix": "a/../b"},
        {"prefix": ""},
        {"keepLast": 0},
        {"keepDaily": -1},
        {"intervalHours": 8761},
        {"autoPrune": 1},
        {"prefix": "a%2fb"},
        {"id": "a/b"},
        {"id": "-opt"},
        {"passwordFile": "/tmp/private"},
    ):
        result = client.post(ROOT + "/jobs", json={**job, "id": "second", "prefix": "second", **patch})
        assert result.status_code == 422, result.text
        assert PASSWORD not in result.text
    vault = client.app.state.storage.vault
    sealed = db.execute("SELECT credentials FROM b2_accounts").fetchone()[0]
    with pytest.raises(StorageError):
        vault.open(db, "account:foreign", sealed)
    path = tmp_path / "usage.b2.key"
    path.unlink()
    assert client.post(f"{ROOT}/accounts/{account_id}/test").json() == {"error": "storage.secret"}
    assert not path.exists()


def test_api_whitelists_provider_endpoints(monkeypatch):
    def wrong_endpoint(url, **kwargs):
        return {
            "accountId": "test",
            "authorizationToken": "synthetic",
            "apiInfo": {
                "storageApi": {
                    "apiUrl": "https://api004.backblazeb2.com.example.test",
                    "s3ApiUrl": "https://s3.us-east-005.backblazeb2.com",
                }
            },
        }

    monkeypatch.setattr(b2_provider, "_call", wrong_endpoint)
    with pytest.raises(StorageError, match="b2.provider"):
        b2_provider.Provider("id", "key")


def test_legacy_import_is_atomic_and_does_not_recreate_removed_jobs(pg_env, tmp_path):
    raw = {
        "id": "daily",
        "tenant": "Example",
        "region": "eu-central-003",
        "bucket": "legacy-account",
        "prefix": "archive",
    }
    for field, value in zip(storage_config.LEGACY_FILES, ("synthetic", "other", PASSWORD), strict=True):
        file = tmp_path / field
        file.write_text(value + "\n")
        raw[field] = str(file)
    config_path = tmp_path / "jobs.json"
    env = {**pg_env, "B2_JOBS_FILE": str(config_path)}
    config_path.write_text(json.dumps([raw, {**raw, "id": "overlap"}]))
    with pytest.raises(ValueError, match="Cannot migrate"):
        create_app(env)
    with closing(connect(pg_env["DATABASE_URL"])) as db:
        assert db.execute("SELECT count(*) FROM b2_accounts").fetchone()[0] == 0
    config_path.write_text(json.dumps([raw]))
    app = create_app(env)
    with closing(connect(pg_env["DATABASE_URL"])) as db:
        assert app.state.storage.vault.password(db, "daily") == PASSWORD
        assert storage_config.jobs(db)[0]["tenant"] == "Example"
        db.execute("DELETE FROM b2_jobs")
    config_path.unlink()
    create_app(env)
    with closing(connect(pg_env["DATABASE_URL"])) as db:
        assert not storage_config.jobs(db)


def test_pruning_requires_fresh_plan_exact_ids_actor_and_usable_lock(api, monkeypatch):
    client, db, _ = api
    create_entries(client)
    client.headers["X-Data-Generation"] = generation(db)
    calls = []
    ids = ["1" * 64]

    def prune(self, expected=None, authorize=None):
        if expected is not None:
            if expected != ids:
                raise StorageError("storage.previewChanged")
            authorize()
            calls.append(expected)
        return list(ids)

    monkeypatch.setattr(backup_jobs.Restic, "prune", prune)
    route = ROOT + "/jobs/house/"
    with connect(client.app.state.config.database_url) as blocker:
        assert acquire(blocker, RECOVERY_LOCK)
        assert client.post(route + "prune-preview").status_code == 429
    result = client.post(route + "prune-preview").json()
    assert result["ids"] == ids
    body = {"previewId": result["previewId"], "confirm": "prune"}
    with pytest.raises(StorageError, match="storage.previewChanged"):
        client.app.state.storage.run(db, storage_config.jobs(db)[0], "prune", body, actor=2)
    settings = client.app.state.config.auth
    db.execute("INSERT INTO sessions VALUES (%s,1,%s)", (auth.session_hash(settings, "other"), now_ms() + 60000))
    client.cookies.set(settings.cookie_name, "other")
    assert client.post(route + "prune", json=body).status_code == 409
    client.cookies.set(settings.cookie_name, ADMIN)
    with monkeypatch.context() as expired:
        expired.setattr(backup_jobs, "now_ms", lambda: now_ms() + backup_jobs.HOUR)
        assert client.post(route + "prune", json=body).status_code == 409
    ids[0] = "2" * 64
    assert client.post(route + "prune", json=body).status_code == 409
    current = client.post(route + "prune-preview").json()
    body["previewId"] = current["previewId"]
    assert client.post(route + "prune", json=body).status_code == 200
    assert client.post(route + "prune", json=body).status_code == 409
    assert calls == [ids]


def test_auto_prune_never_removes_the_new_backup_or_runs_after_check_failure(api, monkeypatch):
    client, _, _ = api
    create_entries(client)
    assert client.put(ROOT + "/jobs/house", json={"autoPrune": True}).status_code == 200
    new = "a" * 64
    removals = [new]
    calls = []

    def prune(self, expected=None, authorize=None):
        if expected is not None:
            authorize()
            calls.append(expected)
        return removals.copy()

    def invalid(self):
        raise StorageError("repository.snapshot")

    monkeypatch.setattr(backup_jobs.Restic, "backup", lambda self, directory: new)
    monkeypatch.setattr(backup_jobs.Restic, "list", lambda self: [{"id": new}])
    monkeypatch.setattr(backup_jobs.Restic, "prune", prune)
    monkeypatch.setattr(backup_jobs.Restic, "check", lambda self: None)
    assert client.post(ROOT + "/jobs/house/backup").status_code == 502
    removals[0] = "b" * 64
    with monkeypatch.context() as failure:
        failure.setattr(backup_jobs.Restic, "check", invalid)
        assert client.post(ROOT + "/jobs/house/backup").status_code == 502
    assert calls == []
    assert client.post(ROOT + "/jobs/house/backup").status_code == 200
    assert calls == [removals]


def test_scheduler_isolates_failures_and_retries_after_one_hour(api, monkeypatch, tmp_path):
    client, db, _ = api
    _, _, job = create_entries(client, interval=24)
    assert client.post(ROOT + "/jobs", json={**job, "id": "remote", "prefix": "remote"}).status_code == 200
    at = now_ms()
    monkeypatch.setattr(backup_jobs, "now_ms", lambda: at)
    uploaded = []

    def backup(self, directory):
        assert (Path(directory) / "usage.db").stat().st_mode & 0o777 == 0o600
        uploaded.append(self.host)
        if self.host == "usage-counter-house":
            raise StorageError("repository.password")
        return "f" * 64

    monkeypatch.setattr(backup_jobs.Restic, "backup", backup)
    monkeypatch.setattr(backup_jobs.Restic, "check", lambda self: None)
    monkeypatch.setattr(backup_jobs.Restic, "list", lambda self: [{"id": "f" * 64}])
    for _ in range(3):
        storage_admin.tick(client.app)
    assert uploaded == ["usage-counter-house", "usage-counter-remote"]
    first, second = client.app.state.storage.status(db)
    assert first["overdue"] and first["lastError"] == "repository.password"
    assert second["nextRun"] == at + 24 * backup_jobs.HOUR
    at += backup_jobs.HOUR
    storage_admin.tick(client.app)
    assert uploaded[-1] == "usage-counter-house"
    assert not list(tmp_path.glob(".backup-stage-*"))


def test_postgres_archive_restore_returns_ledger_only_without_replacing_live_data(api, monkeypatch, tmp_path):
    client, db, _ = api
    create_entries(client)
    db.execute("INSERT INTO objects(name) VALUES ('House A')")
    db.execute("INSERT INTO login_states(state,nonce,verifier,created_at) VALUES ('s','n','private-verifier',1)")
    output = []

    def backup(self, directory):
        body = (Path(directory) / "usage.db").read_bytes()
        for value in (PASSWORD, ACCOUNT["applicationKey"], ACCOUNT["keyId"], "private-verifier", "fixture-cookie"):
            assert value.encode() not in body
        assert db.execute("SELECT token_hash FROM sessions LIMIT 1").fetchone()[0].encode() not in body
        assert db.execute("SELECT credentials FROM b2_accounts").fetchone()[0] not in body
        output.append(body)
        return "a" * 64

    def restore(self, snapshot, directory):
        assert snapshot == "a" * 64
        path = Path(directory) / "usage.db"
        path.touch(mode=0o600)
        path.write_bytes(output[0])

    monkeypatch.setattr(backup_jobs.Restic, "backup", backup)
    monkeypatch.setattr(backup_jobs.Restic, "restore", restore)
    monkeypatch.setattr(backup_jobs.Restic, "check", lambda self: None)
    monkeypatch.setattr(backup_jobs.Restic, "list", lambda self: [{"id": "a" * 64}])
    assert client.post(ROOT + "/jobs/house/backup").status_code == 200
    db.execute("UPDATE objects SET name='House B'")
    body = {"snapshotId": "a" * 64}
    result = client.post(ROOT + "/jobs/house/restore", json=body)
    assert result.status_code == 200 and result.json()["data"]["objects"][0]["name"] == "House A"
    assert ADMIN not in result.text
    assert db.execute("SELECT name FROM objects").fetchone()[0] == "House B"
    output[0] = output[0][:-4]
    assert client.post(ROOT + "/jobs/house/restore", json=body).status_code == 502
    assert not list(tmp_path.glob(".backup-stage-*"))


def test_restricted_application_key_lists_only_authorized_private_buckets(monkeypatch):
    def restricted(url, **kwargs):
        if url.endswith("/b2_authorize_account"):
            return {
                "accountId": "account",
                "authorizationToken": "token",
                "apiInfo": {
                    "storageApi": {
                        "apiUrl": "https://api005.backblazeb2.com",
                        "s3ApiUrl": "https://s3.us-east-005.backblazeb2.com",
                        "allowed": {"buckets": [{"name": "example-bucket"}, {"name": None}]},
                    }
                },
            }
        assert kwargs["body"]["bucketName"] == "example-bucket"
        return {"buckets": [{"accountId": "account", "bucketName": "example-bucket", "bucketType": "allPrivate"}]}

    monkeypatch.setattr(b2_provider, "_call", restricted)
    assert b2_provider.Provider("id", "key").private_buckets() == ["example-bucket"]


def test_private_document_bucket_and_backup_prefixes_are_independent(api):
    client, db, calls = api
    account = client.post(ROOT + "/accounts", json=ACCOUNT).raise_for_status().json()["id"]
    bucket = (
        client.post(
            ROOT + "/buckets",
            json={"name": "document-bucket", "accountId": account, "mode": "create", "confirm": "create"},
        )
        .raise_for_status()
        .json()["id"]
    )
    assert calls[-1] == "b2_create_bucket"
    assert client.get(ROOT + "/jobs").json()["jobs"] == []
    url = "/api/admin/storage"
    before = client.get(url).json()
    assert before["buckets"][0]["id"] == bucket
    config = {"bucketId": bucket, "prefix": "invoices"}
    target = {"provider": "b2", "name": "Documents", "config": config}
    created = client.post(url, json=target)
    assert created.status_code == 201, created.text
    assert created.json()["config"] == config
    assert db.execute("SELECT COUNT(*) FROM b2_jobs").fetchone()[0] == 0
    assert client.delete(ROOT + "/buckets/" + bucket).status_code == 409
    job = {"id": "hourly", "password": PASSWORD, "prefix": "invoices/repository"}
    assert client.post(ROOT + "/jobs", json=job | {"bucketId": bucket}).status_code == 422
    job["storageId"] = created.json()["id"]
    assert client.post(ROOT + "/jobs", json=job).status_code == 409
    assert client.post(ROOT + "/jobs", json=job | {"prefix": "backups"}).status_code == 200
    conflict = target | {"name": "Other", "config": config | {"prefix": "backups/docs"}}
    assert client.post(url, json=conflict).status_code == 409
    assert client.get(url).json()["targets"][0]["id"] == created.json()["id"]


def test_remote_plan_crosses_replicas_and_scheduled_operations_exclude_manual_runs(api, pg_env, monkeypatch):
    first, db, _ = api
    create_entries(first, interval=1)
    route = ROOT + "/jobs/house/"
    peer = TestClient(create_app(signed_env(pg_env)), base_url="http://localhost")
    peer.cookies.update(first.cookies)
    peer.headers.update({"Origin": "http://localhost", "X-Data-Generation": generation(db)})
    ids = ["a" * 64]
    calls = []

    def prune(self, expected=None, authorize=None):
        if expected is not None:
            assert expected == ids
            authorize()
            calls.append(expected)
        return ids

    def backup(self, directory):
        state = peer.get(ROOT + "/jobs").raise_for_status().json()
        assert state["busy"] and state["jobs"][0]["busy"] == "backup"
        assert peer.post(route + "backup").status_code == 429
        storage_admin.tick(peer.app)
        calls.append("backup")
        return "f" * 64

    monkeypatch.setattr(backup_jobs.Restic, "prune", prune)
    monkeypatch.setattr(backup_jobs.Restic, "backup", backup)
    monkeypatch.setattr(backup_jobs.Restic, "check", lambda self: None)
    monkeypatch.setattr(backup_jobs.Restic, "list", lambda self: [{"id": "f" * 64}])
    try:
        storage_admin.tick(first.app)
        assert calls == ["backup"]
        assert not peer.get(ROOT + "/jobs").json()["busy"]
        plan = first.post(route + "prune-preview").raise_for_status().json()
        payload = {"previewId": plan["previewId"], "confirm": "prune"}
        assert peer.post(route + "prune", json=payload).status_code == 200
        assert first.post(route + "prune", json=payload).status_code == 409
        assert calls == ["backup", ids]
        plan = first.post(route + "prune-preview").raise_for_status().json()
        first.put(ROOT + "/jobs/house", json={"keepLast": 9}).raise_for_status()
        payload["previewId"] = plan["previewId"]
        assert peer.post(route + "prune", json=payload).status_code == 409
    finally:
        peer.close()
