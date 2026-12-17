"""Stream verified, encrypted Usage Counter objects. Run inside the Usage Counter application image."""

import hashlib
import io
import json
import logging
import os
import re
import sys
import tarfile
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote, urlencode

from backend import b2_config, document_storage, storage_targets
from backend.b2_jobs import Service
from backend.db import connect, database_url
from backend.repository_objects import _S3, MAX_ENTRIES, _errors, _length, _require, _xml


class NativeB2:
    """Read only the native B2 layout. Reject locks and unrecognized objects."""

    _path = re.compile(r"config|(?:keys|snapshots|index)/[0-9a-f]{64}|data/([0-9a-f]{2})/\1[0-9a-f]{62}")

    def __init__(self, job, vault, db):
        with _errors():
            prefix = job["prefix"]
            _require(job["provider"] == "b2" and b2_config.valid_bucket(job["bucket"]))
            _require(b2_config.REGION.fullmatch(job["region"]))
            _require(isinstance(prefix, str) and len(prefix) <= 256 and b2_config.valid_prefix(prefix))
            key_id, key, _ = vault.account(db, job["accountId"])
            cfg = document_storage.validate_config(
                {
                    "provider": "b2",
                    "bucket": job["bucket"],
                    "region": job["region"],
                    "accessKeyId": key_id,
                    "secretAccessKey": key,
                }
            )
            cfg["endpoint"] = f"https://s3.{cfg['region']}.backblazeb2.com"
            self._client = _S3(cfg)
            self._prefix = prefix + "/"

    def get(self, path):
        with _errors():
            _require(self._path.fullmatch(path))
            data = self._client.get(self._prefix + path)
            _length(len(data))
            return data

    def inventory(self):
        # No delimiter. Follow every page under the exact prefix, including all data shards.
        params = {"list-type": "2", "prefix": self._prefix}
        entries = {}
        cursors = set()
        with _errors():
            for _ in range(1000):
                query = urlencode(sorted(params.items()), quote_via=quote)
                _, raw = self._client.request("GET", "?" + query)
                root = _xml(raw)
                ns = "{http://s3.amazonaws.com/doc/2006-03-01/}" if root.tag.startswith("{") else ""
                _require(root.tag == ns + "ListBucketResult" and root.find(ns + "CommonPrefixes") is None)
                _require(root.findtext(ns + "Prefix", self._prefix) == self._prefix)
                items = root.findall(ns + "Contents")
                _require(root.findtext(ns + "KeyCount", str(len(items))) == str(len(items)))
                for item in items:
                    key = item.findtext(ns + "Key")
                    _require(key.startswith(self._prefix))
                    path = key[len(self._prefix) :]
                    _require(self._path.fullmatch(path) and path not in entries and len(entries) <= MAX_ENTRIES)
                    entries[path] = _length(item.findtext(ns + "Size"))
                truncated = root.findtext(ns + "IsTruncated")
                token = root.findtext(ns + "NextContinuationToken")
                if truncated == "false":
                    _require(not token and "config" in entries)
                    entries.pop("config")
                    return entries
                _require(truncated == "true" and token and len(token) <= 8192 and token not in cursors)
                cursors.add(token)
                params["continuation-token"] = token
            raise OSError


class FlatRepository:
    """Read the REST layout and expose the same paths as a local restic repository."""

    def __init__(self, objects):
        self.objects = objects

    def inventory(self):
        _require(not self.objects.list("locks"))
        entries = {}
        for folder in ("keys", "index", "snapshots", "data"):
            for item in self.objects.list(folder):
                name = item["name"]
                _require(re.fullmatch("[a-f0-9]{64}", name))
                path = f"data/{name[:2]}/{name}" if folder == "data" else f"{folder}/{name}"
                _require(path not in entries)
                entries[path] = _length(item["size"])
        return entries

    def get(self, path):
        if path.startswith("data/"):
            path = "data/" + path.rsplit("/", 1)[1]
        return self.objects.get(path)


class Bundle:
    def __init__(self, output):
        self.stream = output
        self.files = {}

    def add(self, path, data):
        _require(path not in self.files)
        member = tarfile.TarInfo(path)
        member.size = _length(len(data))
        member.mode = 0o600
        self.stream.addfile(member, io.BytesIO(data))
        self.files[path] = hashlib.sha256(data).hexdigest()

    def finish(self, source, layout):
        manifest = {"version": 1, "source": source, "layout": layout, "files": self.files}
        self.add("manifest.json", json.dumps(manifest, separators=(",", ":")).encode())


def repository(bundle, reader, repo):
    before = reader.inventory()
    _require(any(path.startswith("keys/") for path in before))
    config = reader.get("config")
    # Verify index references and authenticate the repository without taking a remote lock.
    repo._command(["--no-lock", "check"])
    bundle.add("repository/config", config)
    for path in sorted(before):
        data = reader.get(path)
        _require(len(data) == before[path] and hashlib.sha256(data).hexdigest() == path.rsplit("/", 1)[1])
        bundle.add("repository/" + path, data)
    _require(reader.inventory() == before and reader.get("config") == config)


def documents(bundle, db, vault, target):
    request = SimpleNamespace(
        state=SimpleNamespace(db=db), app=SimpleNamespace(state=SimpleNamespace(b2=SimpleNamespace(vault=vault)))
    )
    row, settings = storage_targets._destination(request, target)
    cipher = vault.cipher(db)

    def listed():
        return db.execute(
            """SELECT id,remote_key,octet_length(pdf),digest,encode(sha256(pdf),'hex')
            FROM documents WHERE storage_id=%s ORDER BY id""",
            (target,),
        ).fetchall()

    initial = listed()
    _require(initial)
    for doc, key, size, digest, local in initial:
        _require(re.fullmatch("[a-f0-9]{32}", doc) and re.fullmatch(r"[a-f0-9]{32}\.bin", key))
        _require(digest == local)
        body = document_storage.get(settings, key, size + 28)
        _require(len(body) == size + 28)
        plain = cipher.decrypt(body[:12], body[12:], storage_targets._aad(doc, target))
        _require(hashlib.sha256(plain).hexdigest() == digest)
        bundle.add(f"documents/{target}/{doc}/{key}", body)
    storage_targets.check_target(request, target, row["config"])
    _require(initial == listed())


def sources(db):
    result = {}
    for target, provider, enabled in db.execute(
        """SELECT t.id,t.provider,t.enabled FROM storage_targets t
           WHERE EXISTS (SELECT 1 FROM documents d WHERE d.storage_id=t.id) ORDER BY t.id"""
    ):
        _require(re.fullmatch("[a-f0-9]{32}", target))
        result["docs-" + target] = {"enabled": enabled, "provider": provider}
    for job in b2_config.jobs(db):
        result["job-" + b2_config.target(job)] = {"enabled": job["enabled"], "provider": job["provider"]}
    return result


def job_info(db, token):
    (job,) = (job for job in b2_config.jobs(db) if b2_config.target(job) == token)
    _require(job["enabled"])
    # PostgreSQL row revisions detect edits to the job or its credentials during transfer.
    version = db.execute(
        """SELECT j.xmin::text,t.xmin::text,a.xmin::text,b.xmin::text FROM b2_jobs j
           LEFT JOIN storage_targets t ON j.storage_id=t.id
           LEFT JOIN b2_buckets b ON b.id=coalesce(j.bucket_id,t.bucket_id)
           LEFT JOIN b2_accounts a ON b.account_id=a.id WHERE j.id=%s""",
        (job["id"],),
    ).fetchone()
    _require(version)
    return job, version


def export(db, vault, source, out):
    if source == "inventory":
        out.write(json.dumps({"version": 1, "sources": sources(db)}, sort_keys=True).encode() + b"\n")
        return
    _require(sources(db)[source]["enabled"])
    # Refuse an unprovisioned vault before the application can initialize a key.
    _require(db.execute("SELECT 1 FROM b2_meta WHERE name='key'").fetchone() and Path(vault.path).is_file())
    kind, token = source.split("-", 1)
    with tarfile.open(fileobj=out, mode="w|", format=tarfile.USTAR_FORMAT) as tar:
        bundle = Bundle(tar)
        if kind == "docs":
            documents(bundle, db, vault, token)
            layout = "documents"
        else:
            job, version = job_info(db, token)
            service = Service(None, None, 0, vault)
            repo = service._repository(db, job)
            layout = "native" if job["provider"] == "b2" else "flat"
            reader = NativeB2(job, vault, db) if layout == "native" else FlatRepository(repo.objects)
            repository(bundle, reader, repo)
            _require(job_info(db, token) == (job, version))
        bundle.finish(source, layout)


def main():
    key = os.environ.get("B2_MASTER_KEY_FILE") or str(Path(os.environ["DATA_DIR"]) / "usage.b2.key")
    with closing(connect(database_url(os.environ))) as db:
        db.execute("SET default_transaction_read_only TO on")
        export(db, b2_config.Vault(key), sys.argv[1], sys.stdout.buffer)


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        main()
    except Exception:  # noqa: BLE001  Keep provider and database errors out of the server journal.
        sys.exit("External export failed. No complete source archive was produced.")
