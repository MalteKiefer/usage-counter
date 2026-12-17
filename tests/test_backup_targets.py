"""Backup destinations, upgrade safety and encrypted restores using only isolated fixtures."""

import os
import shutil

import pytest

from backend import b2, b2_config, b2_jobs, b2_restic
from backend import db as database
from tests import test_b2
from tests.test_b2 import PASSWORD, ROOT, create_entries
from tests.test_document_storage import DAV, S3, SFTP
from tests.test_restic_bridge import Memory

api = test_b2.api
STORAGE = "/api/admin/storage"
DROPBOX = {"provider": "dropbox", "accessToken": "fake-access-for-testing"}
JOB = {"id": "offsite", "password": PASSWORD, "prefix": "archives/offsite", "intervalHours": 2}


def destination(settings, name="Vault"):
    return {
        "name": name,
        "provider": settings["provider"],
        "config": {k: v for k, v in settings.items() if k != "provider"},
    }


def register(client, settings, name="Vault"):
    result = client.post(STORAGE, json=destination(settings, name))
    assert result.status_code == 201, result.text
    return result.json()["id"]


@pytest.mark.parametrize("settings", [S3, DAV, SFTP, DROPBOX])
def test_shared_destination_schedule_and_scope(api, settings, monkeypatch):
    client, db, _ = api
    storage_id = register(client, settings)
    job = JOB | {"storageId": storage_id}
    assert client.post(ROOT + "/jobs", json=JOB).status_code == 422
    assert client.post(ROOT + "/jobs", json=job | {"bucketId": "a" * 32}).status_code == 422
    assert client.post(ROOT + "/jobs", json=job | {"prefix": "Usage-documents/subpath"}).status_code == 409
    assert client.post(ROOT + "/jobs", json=job | {"prefix": "../docs"}).status_code == 422
    assert client.post(ROOT + "/jobs", json=job).status_code == 200
    assert client.post(ROOT + "/jobs", json=job | {"id": "other", "prefix": "ARCHIVES"}).status_code == 409
    raw = client.get(ROOT)
    assert PASSWORD not in raw.text and "fake-access" not in raw.text and "offline-password" not in raw.text
    assert raw.json()["targets"] == [
        {
            "name": "Vault",
            "id": storage_id,
            "provider": settings["provider"],
            "prefix": "usage-documents",
            "enabled": True,
        }
    ]
    status = raw.json()["jobs"][0]
    assert status["enabled"] and status["nextRun"] and status["storageName"] == "Vault"
    assert status["storageId"] == storage_id and status["bucketId"] is None
    target_url = STORAGE + "/" + storage_id
    target = client.get(STORAGE).json()["targets"][0]
    assert target["linked"]
    edit = {"provider": target["provider"], "name": target["name"], "config": target["config"]}
    assert (
        client.put(target_url, json=edit | {"config": target["config"] | {"prefix": "elsewhere"}}).status_code
        == 409
    )
    assert client.put(target_url, json=edit | {"enabled": False}).status_code == 200
    disabled = client.get(ROOT).json()["jobs"][0]
    assert not disabled["enabled"] and disabled["nextRun"] is None and not disabled["overdue"]
    assert client.post(ROOT + "/offsite/test").json()["error"] == "storage.disabled"
    assert client.post(ROOT + "/jobs", json=job | {"id": "two", "prefix": "offsite2"}).status_code == 409
    assert client.put(ROOT + "/jobs/offsite", json={"keepLast": 3}).status_code == 200
    before = []
    monkeypatch.setattr(
        b2_jobs.Restic, "backup", lambda self, directory: before.append(self.objects.prefix) or "a" * 64
    )
    monkeypatch.setattr(b2_jobs.Restic, "list", lambda self: [{"id": "a" * 64}])
    monkeypatch.setattr(b2_jobs.Restic, "check", lambda self: None)
    b2.tick(client.app)
    assert not before
    assert client.put(target_url, json=edit | {"enabled": True}).status_code == 200
    b2.tick(client.app)
    assert before == ["archives/offsite/"]
    assert client.get(ROOT).json()["jobs"][0]["lastSuccess"]
    assert b2_config.jobs(db)[0]["keepLast"] == 3


def test_native_b2_job_and_shared_bucket_survive_reinitialization(api, monkeypatch):
    client, db, _ = api
    account, bucket, job = create_entries(client)
    original = b2_config.jobs(db)[0]
    location = b2_config.target(original)
    target = register(client, {"provider": "b2", "bucketId": bucket})
    assert client.post(ROOT + "/jobs", json=JOB | {"prefix": "house/day", "storageId": target}).status_code == 409
    assert client.post(ROOT + "/jobs", json=JOB | {"storageId": target}).status_code == 200
    assert client.post(ROOT + "/jobs", json=job | {"id": "other", "prefix": "archives"}).status_code == 409
    assert (
        client.post(
            STORAGE, json=destination({"provider": "b2", "bucketId": bucket, "prefix": "archives"}, "Office")
        ).status_code
        == 409
    )
    database.initialize(db)
    native, shared = b2_config.jobs(db)
    assert native == original and b2_config.target(native) == location
    assert shared["storageId"] == target and shared["accountId"] == account and not shared["bucketId"]

    def init(self):
        assert self.objects is None
        assert (
            self.env["RESTIC_REPOSITORY"]
            == "s3:https://s3.us-east-005.backblazeb2.com/existing-bucket/archives/offsite"
        )

    monkeypatch.setattr(b2_jobs.Restic, "init", init)
    assert client.post(ROOT + "/offsite/init").status_code == 200


def test_nested_folder_aliases_and_credential_reuse_are_rejected(api):
    client, _, _ = api
    first = register(client, DAV)
    other = register(client, DAV | {"endpoint": DAV["endpoint"] + "archives", "prefix": "docs"}, "Nested")
    assert (
        client.post(ROOT + "/jobs", json=JOB | {"storageId": first, "password": DAV["password"]}).status_code
        == 422
    )
    assert client.post(ROOT + "/jobs", json=JOB | {"storageId": first}).status_code == 200
    assert (
        client.post(
            ROOT + "/jobs", json=JOB | {"storageId": other, "id": "second", "prefix": "offsite/other"}
        ).status_code
        == 409
    )
    conflict = DAV | {"endpoint": DAV["endpoint"] + "archives", "prefix": "offsite/docs"}
    assert client.post(STORAGE, json=destination(conflict, "Conflict")).status_code == 409


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_backup_job_runs_through_api_and_restores_encrypted_archive(api, monkeypatch):
    client, db, _ = api
    target = register(client, DROPBOX)
    assert client.post(ROOT + "/jobs", json=JOB | {"storageId": target}).status_code == 200
    repo = Memory()

    def adapter(config, prefix):
        assert config["provider"] == "dropbox" and prefix == JOB["prefix"]
        return repo

    monkeypatch.setattr(b2_jobs, "Objects", adapter)
    execute = b2_restic._execute

    def isolated(args, env, *others):
        assert set(env) == {"RESTIC_PASSWORD", "RESTIC_REPOSITORY", "PATH", "TZ"}
        assert env["RESTIC_REPOSITORY"].startswith("rest:http://127.0.0.1:")
        return execute(args, env | {"PATH": os.environ["PATH"]}, *others)

    monkeypatch.setattr(b2_restic, "_execute", isolated)
    db.execute("INSERT INTO objects(name) VALUES ('Restored example')")
    path = ROOT + "/offsite/"
    for action in ("init", "test", "backup", "check"):
        result = client.post(path + action)
        assert result.status_code == 200, (action, result.text)
    assert all(b"Restored example" not in cipher for cipher in repo.items.values())
    db.execute("UPDATE objects SET name='Live example'")
    snapshot = client.post(path + "list").raise_for_status().json()["snapshots"][0]["id"]
    result = client.post(path + "restore", json={"snapshotId": snapshot}).raise_for_status().json()
    assert result["data"]["objects"][0]["name"] == "Restored example"
    assert client.post("/api/restore/preview", json=result).raise_for_status().json()["incoming"]["objects"] == 1
    assert db.execute("SELECT name FROM objects").fetchone()[0] == "Live example"
    assert not repo.list("locks")
