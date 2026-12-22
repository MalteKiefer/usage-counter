"""The offline replication path may never change provider data or expose credentials."""

import hashlib
import io
import json
import os
import shutil
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest
from cryptography.exceptions import InvalidTag

from backend import backup_jobs, db, document_storage, restic, storage_config, storage_targets
from scripts import external_backup as mirror
from scripts import external_restore, external_service
from tests.test_restic import JOB
from tests.test_restic_bridge import Memory

TARGET = "a" * 32
DOC = "b" * 32
KEY = "c" * 32 + ".bin"
PDF = b"%PDF-1.6\nsynthetic external test document\n%%EOF"


def test_vault_readonly_and_remote_copy(pg_env, tmp_path, monkeypatch):
    vault = storage_config.Vault(str(tmp_path / "vault"))
    with db.connect(pg_env["DATABASE_URL"]) as conn:
        db.initialize(conn)
        stream = io.BytesIO()
        mirror.export(conn, vault, "inventory", stream)
        assert not json.loads(stream.getvalue())["sources"] and not Path(vault.path).exists()
        conn.execute("INSERT INTO objects (name) VALUES ('Test')")
        conn.execute("INSERT INTO meters (object_id,kind,name) VALUES (1,'power','Test')")
        token = {"accessToken": "fake-offline-access", "prefix": "doc"}
        sealed = vault.seal(conn, f"document-target:{TARGET}:dropbox", token)
        conn.execute(
            "INSERT INTO storage_targets VALUES(%s,'Test','dropbox',null,'doc',%s,true)", (TARGET, sealed)
        )
        conn.execute(
            "INSERT INTO documents VALUES(%s,1,'contract','hidden.pdf',0,%s,%s,%s,%s,null,null)",
            (DOC, PDF, hashlib.sha256(PDF).hexdigest(), TARGET, KEY),
        )
        nonce = os.urandom(12)
        blob = nonce + vault.cipher(conn).encrypt(nonce, PDF, storage_targets._aad(DOC, TARGET))
        reader = Mock(return_value=blob)
        monkeypatch.setattr(document_storage, "get", reader)
        source = "docs-" + TARGET
        conn.execute("SET default_transaction_read_only TO on")
        output = tmp_path / "docs.tar"
        with output.open("xb") as f:
            mirror.export(conn, vault, source, f)
        reader.assert_called_once_with({"provider": "dropbox", **token}, KEY, len(PDF) + 28)
        raw = output.read_bytes()
        assert blob in raw and not any(p in raw for p in (PDF, b"hidden.pdf", b"fake-offline-access"))
        dest = tmp_path / "verified"
        external_restore.unpack(output, dest)
        cipher = (dest / "documents" / TARGET / DOC / KEY).read_bytes()
        assert (
            cipher == blob
            and vault.cipher(conn).decrypt(cipher[:12], cipher[12:], storage_targets._aad(DOC, TARGET)) == PDF
        )
        reader.return_value = blob[:-1] + bytes([blob[-1] ^ 1])
        with pytest.raises(InvalidTag):
            mirror.export(conn, vault, source, io.BytesIO())
        reader.reset_mock()
        conn.execute("SET default_transaction_read_only TO off")
        conn.execute("UPDATE storage_targets SET enabled=false")
        assert not mirror.sources(conn)[source]["enabled"]
        with pytest.raises(OSError):
            mirror.export(conn, vault, source, io.BytesIO())
        reader.assert_not_called()


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_export_whole_repository_without_writes(pg_env, tmp_path, monkeypatch):
    vault = storage_config.Vault(str(tmp_path / "vault"))
    store = Memory()
    monkeypatch.setattr(backup_jobs, "Objects", lambda *_: store)
    execute = restic._execute

    def offline(args, env, *other):
        assert env["RESTIC_REPOSITORY"].startswith("rest:http://127.0.0.1:")
        return execute(args, env | {"PATH": os.environ["PATH"]}, *other)

    monkeypatch.setattr(restic, "_execute", offline)
    with db.connect(pg_env["DATABASE_URL"]) as conn:
        db.initialize(conn)
        sealed = vault.seal(
            conn, f"document-target:{TARGET}:dropbox", {"prefix": "doc", "accessToken": "synthetic"}
        )
        conn.execute(
            "INSERT INTO storage_targets VALUES(%s,'archive','dropbox',null,'doc',%s,true)", (TARGET, sealed)
        )
        storage_config.save_job(
            conn,
            vault,
            {
                "id": JOB["id"],
                "password": "synthetic-replicated-password",
                "storageId": TARGET,
                "prefix": "archives",
            },
        )
        (job,) = storage_config.jobs(conn)
        source = "job-" + storage_config.target(job)
        repo = backup_jobs.Service(None, None, 0, vault)._repository(conn, job)
        repo.init()
        snapshots = {}
        for n in range(2):
            stage = tmp_path / f"stage{n}"
            stage.mkdir(mode=0o700)
            original = stage / "usage.db"
            original.touch(mode=0o600)
            original.write_bytes(f"synthetic data {n}".encode())
            snapshots[repo.backup(stage)] = original.read_bytes()
        before = store.items.copy()
        monkeypatch.setattr(store, "delete", lambda *_: pytest.fail("remote delete"))
        monkeypatch.setattr(store, "put", lambda *_: pytest.fail("remote write"))
        conn.execute("SET default_transaction_read_only TO on")
        bundle = tmp_path / "repo.tar"
        with bundle.open("xb") as output:
            mirror.export(conn, vault, source, output)
        assert store.items == before
        assert all(data not in bundle.read_bytes() for data in snapshots.values())
        recovered = tmp_path / "offline"
        external_restore.unpack(bundle, recovered)
        local = {
            "PATH": os.environ["PATH"],
            "RESTIC_REPOSITORY": str(recovered / "repository"),
            "RESTIC_PASSWORD": vault.password(conn, job["id"]),
        }

        def offline_restic(*args):
            return subprocess.check_output(["restic", "--no-lock", "--no-cache", *args], env=local)

        offline_restic("check", "--read-data")
        assert {v["id"] for v in json.loads(offline_restic("snapshots", "--json"))} == set(snapshots)
        for id, data in snapshots.items():
            assert offline_restic("dump", id, "/usage.db") == data


def test_reject_lock_damage_and_change():
    store = Memory()
    data = b"fixture"
    key = "keys/" + hashlib.sha256(data).hexdigest()
    store.items = {"config": b"config", key: data}
    reader = mirror.FlatRepository(store)
    bundle = Mock()
    repo = Mock()
    store.items["locks/" + "a" * 64] = data
    with pytest.raises(OSError):
        mirror.repository(bundle, reader, repo)
    repo._command.assert_not_called()
    store.items = {"config": b"config", key: b"broken!"}
    with pytest.raises(OSError):
        mirror.repository(bundle, reader, repo)
    store.items[key] = data
    repo._command.side_effect = lambda *_: store.items.update(config=b"rotated")
    with pytest.raises(OSError):
        mirror.repository(bundle, reader, repo)


def test_one_missing_source_does_not_block_independent_copies(monkeypatch):
    names = ["docs-" + TARGET, "job-" + "b" * 64, "job-" + "c" * 64]
    catalog = {name: {"enabled": i != 2, "provider": "sftp"} for i, name in enumerate(names)}
    monkeypatch.setattr(external_service, "web", lambda: "d" * 12)
    monkeypatch.setattr(external_service, "inventory", lambda _: catalog)
    calls = []

    def save(tag, filename, command=(), payload=None):
        calls.append(filename)
        if filename == names[0] + ".tar":
            raise ValueError
        if tag == "usage-external-index":
            status = json.loads(payload)
            assert status["disabled"] == [names[2]] and status["failed"] == [names[0]]
            assert status["snapshots"] == {names[1]: "e" * 64}
        return "e" * 64

    monkeypatch.setattr(external_service, "backup", save)
    with pytest.raises(ValueError):
        external_service.run()
    assert calls == [names[0] + ".tar", names[1] + ".tar", "usage-external.json"]


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_restic_stdin_rejects_failed_producers(monkeypatch, tmp_path):
    password = tmp_path / "password"
    password.write_bytes(os.urandom(32).hex().encode())
    repo = tmp_path / "outer"
    command = ["restic", "--repo", str(repo), "--password-file", str(password), "--no-cache"]
    env = {"PATH": os.environ["PATH"]}
    subprocess.run([*command, "init"], env=env, check=True)
    original_run = subprocess.run

    def isolated(args, **kwargs):
        # Exercise the actual command line. Isolate the transport from systemd and all server credentials.
        assert args[0] == "/usr/bin/systemd-run"
        options = args[args.index("backup") :]
        return original_run([*command, *options], env=env, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(subprocess, "run", isolated)
        index = external_service.backup("usage-external-index", "index.json", payload=b"{}")
        snap = external_service.backup("usage-external", "good.tar", ["/bin/sh", "-c", "printf synthetic"])
        with pytest.raises(subprocess.CalledProcessError):
            external_service.backup("usage-external", "bad.tar", ["/bin/sh", "-c", "printf partial; exit 1"])
    rows = json.loads(subprocess.check_output([*command, "--no-lock", "snapshots", "--json"], env=env))
    assert {row["id"] for row in rows} == {index, snap}
    assert subprocess.check_output([*command, "--no-lock", "dump", snap, "/good.tar"], env=env) == b"synthetic"


def test_reject_ambiguous_containers_and_invalid_sources(monkeypatch):
    monkeypatch.setattr(subprocess, "check_output", lambda *a, **k: "123456789abc web52\n456789012abc web53\n")
    with pytest.raises(ValueError):
        external_service.web()
    for arg in ("--version", "docs-" + "a" * 32 + "/other", "job-key"):
        with pytest.raises(ValueError):
            external_service.stream("a" * 12, arg)


def test_vault_path_does_not_require_data_dir_when_key_file_is_set():
    assert storage_config.vault_path({"STORAGE_MASTER_KEY_FILE": "/vault/vault-key"}) == "/vault/vault-key"
    with pytest.raises(ValueError):
        storage_config.vault_path({}, "")
