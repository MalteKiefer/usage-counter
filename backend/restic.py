"""Restic repositories over native B2 or a single operation loopback backend."""

import json
import os
import re
import selectors
import stat
import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path

from .storage_config import StorageError

SNAPSHOT = re.compile(r"[a-f0-9]{64}")
MAX_OUTPUT = 16 * 1024**2
TIMEOUT = 1800
MAX_DATABASE = 1024**3


def staging_file(directory, *, existing=False):
    directory = Path(directory)
    info = directory.lstat()
    if (
        not directory.is_absolute()
        or not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.geteuid()
        or (stat.S_IMODE(info.st_mode) & ~stat.S_ISGID) != 0o700
    ):
        raise StorageError("repository.snapshot")
    path = directory / "usage.db"
    if list(directory.iterdir()) != ([path] if existing else []):
        raise StorageError("repository.snapshot")
    if existing:
        info = path.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600
        ):
            raise StorageError("repository.snapshot")
    return path


def _execute(args, env, source=None, destination=None):
    deadline = time.monotonic() + TIMEOUT
    output = bytearray()
    count = 0
    with subprocess.Popen(
        ["restic", "--no-cache", "--compression", "auto", *args],
        cwd=os.path.dirname(source.name) if source else None,
        env=env,
        stdin=source or subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise StorageError("repository.limit")
                    chunk = os.read(process.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    count += len(chunk)
                    if count > (MAX_DATABASE if destination else MAX_OUTPUT):
                        raise StorageError("repository.limit")
                    if destination:
                        destination.write(chunk)
                    else:
                        output.extend(chunk)
            status = process.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            raise StorageError("repository.limit") from None
        finally:
            if process.poll() is None:
                process.kill()
        if status:
            raise StorageError(
                {10: "repository.uninitialized", 11: "repository.locked", 12: "repository.password"}.get(
                    status, "storage.failed"
                )
            )
        if destination and not count:
            raise StorageError("repository.snapshot")
    return output.strip()


class Restic:
    def __init__(self, job, key_id, key, password, *, objects=None):
        # Do not inherit credentials, proxy settings or command hooks.
        self.objects = objects
        self.env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
            "TZ": "UTC",
            "RESTIC_PASSWORD": password,
        }
        if objects is None:
            self.env.update(
                {
                    "AWS_ACCESS_KEY_ID": key_id,
                    "AWS_SECRET_ACCESS_KEY": key,
                    "AWS_DEFAULT_REGION": job["region"],
                    "RESTIC_REPOSITORY": f"s3:https://s3.{job['region']}.backblazeb2.com/{job['bucket']}/{job['prefix']}",
                }
            )
        self.host = "usage-counter-" + job["id"]
        self.tag = "usage-counter:" + job["id"]
        self.labels = ["--host", self.host, "--tag", self.tag]
        self.scope = [*self.labels, "--path", "/usage.db"]
        self.keep_last = job["keepLast"]
        self.retention = []
        for unit in ("last", "daily", "weekly", "monthly"):
            value = job["keep" + unit.title()]
            if value:
                self.retention.extend(["--keep-" + unit, str(value)])

    def _command(self, args, *, source=None, destination=None, prune=False):
        if self.objects is None:
            return _execute(args, self.env, source, destination)
        from .restic_bridge import serve

        # No cloud credentials enter the subprocess. Permit collection only during the approved write.
        with serve(self.objects, allow_prune=prune) as url:
            return _execute(
                ["-o", "rest.connections=2", *args], {**self.env, "RESTIC_REPOSITORY": url}, source, destination
            )

    def init(self):
        self._command(["init"])

    def _ours(self, snapshot):
        return (
            snapshot.get("hostname") == self.host
            and snapshot.get("tags") == [self.tag]
            and snapshot.get("paths") == ["/usage.db"]
            and SNAPSHOT.fullmatch(snapshot.get("id", ""))
        )

    def list(self):
        snapshots = json.loads(self._command(["snapshots", "--json", *self.scope]))
        result = []
        for item in snapshots:
            if self._ours(item):
                timestamp = datetime.fromisoformat(item["time"])
                if timestamp.tzinfo is None:
                    raise StorageError("repository.snapshot")
                iso = timestamp.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                result.append({"id": item["id"], "time": iso})
        return sorted(result, key=lambda row: row["time"], reverse=True)

    def backup(self, directory):
        path = staging_file(directory, existing=True)
        with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW)) as source:
            size = os.fstat(source.fileno()).st_size
            if not 0 < size <= MAX_DATABASE:
                raise StorageError("repository.limit")
            output = self._command(
                ["backup", "--json", *self.labels, "--stdin", "--stdin-filename", "usage.db"],
                source=source,
            )
        summary = json.loads(output.splitlines()[-1])
        if (
            summary.get("message_type") != "summary"
            or summary.get("total_files_processed") != 1
            or summary.get("total_bytes_processed") != size
            or not SNAPSHOT.fullmatch(summary.get("snapshot_id", ""))
        ):
            raise StorageError("repository.snapshot")
        return summary["snapshot_id"]

    def check(self, full=False):
        self._command(["check", "--read-data"] if full else ["check"])

    def restore(self, snapshot, directory):
        if not SNAPSHOT.fullmatch(snapshot) or not any(item["id"] == snapshot for item in self.list()):
            raise StorageError("repository.snapshot")
        path = staging_file(directory)
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(fd, "wb") as file:
                self._command(["dump", snapshot, "/usage.db"], destination=file)
                file.flush()
                os.fsync(file.fileno())
        except Exception:
            path.unlink(missing_ok=True)
            raise

    def prune(self, expected=None, authorize=None):
        output = self._command(
            ["forget", "--json", "--dry-run", *self.scope, "--group-by", "host,paths,tags", *self.retention],
        )
        ids = []
        for group in json.loads(output or "[]"):
            remove = group.get("remove") or []
            if not remove:
                continue
            keep = group.get("keep") or []
            combined = keep + remove
            if (
                len(keep) < self.keep_last
                or not all(self._ours(row) for row in combined)
                or len({row["id"] for row in combined}) != len(combined)
            ):
                raise StorageError("repository.snapshot")
            ids.extend(row["id"] for row in remove)
        ids.sort()
        if expected is not None:
            if ids != sorted(expected):
                raise StorageError("storage.previewChanged")
            if ids:
                if authorize:
                    authorize()
                # Never evaluate a retention policy on the write path.
                self._command(["forget", "--prune", *ids], prune=True)
        return ids
