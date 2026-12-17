"""CronJobs must fail closed on partial backups without leaking recovery credentials."""

import io
import json
import os
import shutil
import subprocess
import tarfile
from unittest.mock import Mock

import pytest

from backend import db, storage_config
from backend import kube_backup as backup


def projection(tmp_path, monkeypatch):
    folder = tmp_path / "recovery"
    generation = folder / "..2026_12_18"
    generation.mkdir(parents=True)
    (folder / "..data").symlink_to(generation)
    for name in ("password", "runtime.json", "saml.xml"):
        (generation / name).write_bytes(b"{}" if name == "runtime.json" else ("synthetic " + name).encode())
        (folder / name).symlink_to("..data/" + name)
    monkeypatch.setattr(backup, "RECOVERY", folder)
    return generation


def test_projected_files_are_regular_private_and_confined(monkeypatch, tmp_path):
    generation = projection(tmp_path, monkeypatch)
    data = backup.configuration(b"a" * 32)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        assert set(archive.getnames()) == {
            "config/password",
            "config/runtime.json",
            "config/saml.xml",
            "vault-key",
        }
        assert all(m.isreg() and m.mode == 0o600 for m in archive.getmembers())
        assert archive.extractfile("config/password").read() == b"synthetic password"
        assert archive.extractfile("vault-key").read() == b"a" * 32
    (generation / "runtime.json").write_text(json.dumps({"POSTGRES_HOST": "stale-source"}))
    monkeypatch.setenv("POSTGRES_HOST", "active-source")
    with pytest.raises(ValueError):
        backup.configuration(b"a" * 32)
    (generation / "runtime.json").write_bytes(b"{}")
    other = tmp_path / "other"
    other.write_bytes(b"synthetic")
    (generation / "unexpected").symlink_to(other)
    with pytest.raises(OSError):
        backup.configuration(b"a" * 32)


def test_destination_never_accepts_arbitrary_backends_or_inherited_hooks():
    env = {
        "RESTIC_REPOSITORY": "s3:https://s3.eu-central-003.backblazeb2.com/example-bucket/archive",
        "RESTIC_PASSWORD": "fake-restic",
        "AWS_ACCESS_KEY_ID": "fake-id",
        "AWS_SECRET_ACCESS_KEY": "fake-application-key",
        "RESTIC_PASSWORD_COMMAND": "irrelevant",
        "POSTGRES_PASSWORD": "fake-postgres",
        "PATH": os.environ["PATH"],
    }
    output = backup.destination(env)
    assert output["AWS_DEFAULT_REGION"] == "eu-central-003"
    assert output["AWS_SECRET_ACCESS_KEY"] == "fake-application-key"
    assert "RESTIC_PASSWORD_COMMAND" not in output and "POSTGRES_PASSWORD" not in output
    for target in ("rclone:host:data", "/data", env["RESTIC_REPOSITORY"] + "/../escape"):
        with pytest.raises(ValueError):
            backup.destination(env | {"RESTIC_REPOSITORY": target})


def test_db_command_excludes_credentials_and_rejects_empty_snapshots(monkeypatch):
    monkeypatch.setenv("RESTIC_PASSWORD", "private-repository-value")
    monkeypatch.setenv("POSTGRES_PASSWORD", "private-postgres-value")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "private-destination-value")
    monkeypatch.setenv("POSTGRES_PASSWORD_FILE", "/recovery/password")
    result = {
        "message_type": "summary",
        "snapshot_id": "a" * 64,
        "total_files_processed": 1,
        "total_bytes_processed": 0,
    }
    command = Mock(return_value=json.dumps(result).encode())
    monkeypatch.setattr(subprocess, "check_output", command)
    with pytest.raises(ValueError):
        backup.save({}, "run-1", "usage-postgresql", backup.DATABASE, source=backup.DATABASE)
    args = command.call_args.args[0]
    assert "--stdin-from-command" in args and "POSTGRES_PASSWORD_FILE=/recovery/password" in args
    assert args[args.index("--") + 1 :][:2] == ["env", "-i"]
    assert not any("private-" in item for item in args)


def test_missing_or_mismatched_vault_fails_before_upload(pg_env, tmp_path, monkeypatch):
    dsn = tmp_path / "dsn"
    dsn.write_text(pg_env["DATABASE_URL"])
    key = tmp_path / "key"
    with db.connect(pg_env["DATABASE_URL"]) as conn:
        db.initialize(conn)
        storage_config.Vault(str(key)).cipher(conn)
    key.write_bytes(b"x" * 32)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("DATABASE_URL_FILE", str(dsn))
    monkeypatch.setenv("RESTIC_REPOSITORY", "/restic")
    monkeypatch.setenv("RESTIC_PASSWORD", "fake")
    monkeypatch.setenv("STORAGE_MASTER_KEY_FILE", str(key))
    monkeypatch.setattr(backup, "save", lambda *_a, **_kw: pytest.fail("unexpected upload"))
    with pytest.raises(storage_config.StorageError):
        backup.run()


def test_external_index_survives_partial_failure(monkeypatch):
    failed, saved, paused = ["docs-" + letter * 32 for letter in "abc"]
    catalog = {s: {"enabled": s != paused, "provider": "webdav"} for s in (failed, saved, paused)}
    monkeypatch.setattr(backup.external_backup, "sources", lambda _: catalog)
    result = {}

    def record(env, run, tag, filename, *, data=None, source=None):
        assert run == "run-test" and source != paused
        if source == failed:
            raise subprocess.CalledProcessError(1, ["test"])
        if tag == "usage-external-index":
            result.update(json.loads(data))
        return "a" * 64

    monkeypatch.setattr(backup, "save", record)
    with pytest.raises(ValueError):
        backup.mirror({}, "run-test", None)
    assert result["failed"] == [failed] and result["disabled"] == [paused]
    assert result["stable"] and result["snapshots"] == {saved: "a" * 64}


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_restic_never_initializes_or_accepts_partial_dumps(tmp_path, monkeypatch):
    repo = tmp_path / "test-repository"
    monkeypatch.setattr(backup, "LOCAL", str(repo))
    env = backup.destination(
        {"PATH": os.environ["PATH"], "RESTIC_REPOSITORY": str(repo), "RESTIC_PASSWORD": "local-test"}
    )
    with pytest.raises(subprocess.CalledProcessError):
        backup.save(env, "run-test", "usage-config", backup.CONFIG, data=b"synthetic")
    assert not (repo / "config").exists()
    subprocess.run(["restic", "--no-cache", "init"], env=env, check=True)
    monkeypatch.setenv("DATABASE_URL_FILE", str(tmp_path / "absent"))
    with pytest.raises(subprocess.CalledProcessError):
        backup.save(env, "run-test", "usage-postgresql", backup.DATABASE, source=backup.DATABASE)
    snapshots = subprocess.check_output(["restic", "--no-cache", "snapshots", "--json"], env=env)
    assert not json.loads(snapshots)


def test_external_replication_cannot_overlap_a_running_job(pg_env, tmp_path, monkeypatch):
    dsn = tmp_path / "dsn"
    dsn.write_text(pg_env["DATABASE_URL"])
    key = tmp_path / "vault"
    projection(tmp_path, monkeypatch)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("DATABASE_URL_FILE", str(dsn))
    monkeypatch.setenv("RESTIC_REPOSITORY", "/restic")
    monkeypatch.setenv("RESTIC_PASSWORD", "fake")
    monkeypatch.setenv("STORAGE_MASTER_KEY_FILE", str(key))
    monkeypatch.setenv("BACKUP_EXTERNAL", "true")
    verify, mirror = Mock(), Mock()
    monkeypatch.setattr(backup, "save", Mock(return_value="a" * 64))
    monkeypatch.setattr(backup, "verify", verify)
    monkeypatch.setattr(backup, "mirror", mirror)
    with db.connect(pg_env["DATABASE_URL"]) as conn:
        db.initialize(conn)
        storage_config.Vault(str(key)).cipher(conn)
        assert db.acquire(conn, db.RECOVERY_LOCK)
        with pytest.raises(SystemExit, match="External backup deferred"):
            backup.run()
    verify.assert_called_once()
    mirror.assert_not_called()
    backup.run()
    mirror.assert_called_once()
