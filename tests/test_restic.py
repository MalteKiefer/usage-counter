"""PYTHONPATH=/app python tests/test_restic.py runs the offline image smoke check."""

import os
import secrets
import shutil
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend import restic
from backend.restic import Restic
from backend.storage_config import StorageError

JOB = {
    "id": "offline",
    "region": "us-west-004",
    "bucket": "offline-check",
    "prefix": "sample",
    "keepLast": 1,
    "keepDaily": 0,
    "keepWeekly": 0,
    "keepMonthly": 0,
}


def ledger(root, value):
    directory = root / str(value)
    directory.mkdir(mode=0o700)
    path = directory / "usage.db"
    path.touch(mode=0o600)
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE readings (value INTEGER)")
        db.execute("INSERT INTO readings VALUES (?)", (value,))
        db.commit()
    return directory


class ResticTests(unittest.TestCase):
    def test_isolated_accounts(self):
        names = {
            "PATH",
            "TZ",
            "RESTIC_REPOSITORY",
            "RESTIC_PASSWORD",
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_DEFAULT_REGION",
        }
        for label in ("first", "second"):
            job = {**JOB, "bucket": label + "-backup", "id": label, "prefix": "store/" + label}
            client = Restic(job, "id-" + label, "key-" + label, "password-" + label)
            self.assertEqual(set(client.env), names)
            self.assertEqual(
                client.env["RESTIC_REPOSITORY"],
                f"s3:https://s3.us-west-004.backblazeb2.com/{label}-backup/store/{label}",
            )
            self.assertEqual(client.env["AWS_ACCESS_KEY_ID"], "id-" + label)
            self.assertEqual(client.env["AWS_SECRET_ACCESS_KEY"], "key-" + label)
            self.assertEqual(client.env["RESTIC_PASSWORD"], "password-" + label)

    def test_snapshot_identity(self):
        client = Restic(JOB, "id", "key", "password")
        for value in ("latest", "a" * 8, "b" * 63, "C" * 64):
            with self.assertRaisesRegex(StorageError, "repository.snapshot"):
                client.restore(value, "/unused")
        with patch.object(restic, "_execute", return_value=b'[{"hostname":"foreign"}]'):
            self.assertEqual(client.list(), [])
            with self.assertRaisesRegex(StorageError, "repository.snapshot"):
                client.restore("a" * 64, "/unused")

    def test_staging_accepts_setgid_directory(self):
        with TemporaryDirectory() as root:
            directory = Path(root) / "stage"
            directory.mkdir(mode=0o700)
            directory.chmod(0o2700)
            self.assertEqual(restic.staging_file(directory), directory / "usage.db")
            directory.chmod(0o2750)
            with self.assertRaisesRegex(StorageError, "repository.snapshot"):
                restic.staging_file(directory)

    @unittest.skipUnless(shutil.which("restic"), "native restic is checked in the runtime image")
    def test_encrypted_repository(self):
        with TemporaryDirectory() as root:
            directory = Path(root)
            password = secrets.token_hex(32)

            def local(name, secret=password):
                repo = Restic({**JOB, "id": name}, "fixture", "fixture-key", secret)
                repo.env = {
                    "RESTIC_REPOSITORY": str(directory / "repository"),
                    "RESTIC_PASSWORD": repo.env["RESTIC_PASSWORD"],
                    "PATH": os.environ["PATH"],
                }
                return repo

            client, other = local("offline"), local("other")
            client.init()
            self.assertEqual(client.list(), [])
            self.assertEqual(client.prune(), [])
            first = client.backup(ledger(directory, 1))
            source = ledger(directory, 2)
            second = client.backup(source)
            foreign = other.backup(source)
            self.assertEqual([row["id"] for row in client.list()], [second, first])
            client.check(full=True)
            restored = directory / "restore"
            restored.mkdir(mode=0o700)
            with self.assertRaisesRegex(StorageError, "repository.snapshot"):
                client.restore(foreign, restored)
            client.restore(second, restored)
            self.assertEqual(list(restored.iterdir()), [restored / "usage.db"])
            self.assertEqual((restored / "usage.db").stat().st_mode & 0o777, 0o600)
            self.assertEqual((restored / "usage.db").read_bytes(), (source / "usage.db").read_bytes())
            self.assertEqual(client.prune(), [first])
            with self.assertRaisesRegex(StorageError, "storage.previewChanged"):
                client.prune([second])
            self.assertEqual(client.prune([first]), [first])
            self.assertEqual([row["id"] for row in client.list()], [second])
            self.assertEqual([row["id"] for row in other.list()], [foreign])
            client.check()
            with self.assertRaisesRegex(StorageError, "repository.password"):
                local("offline", secrets.token_hex(32)).list()


if __name__ == "__main__":
    if not shutil.which("restic"):
        raise SystemExit("restic missing from runtime image")
    unittest.main()
