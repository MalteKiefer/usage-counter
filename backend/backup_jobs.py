"""Serialized scheduled and interactive backup operations."""

import hashlib
import json
import logging
from tempfile import TemporaryDirectory
from uuid import uuid4

from . import storage_config as config
from .core import ApiError, now_ms
from .repository_objects import Objects
from .restic import SNAPSHOT, Restic, staging_file
from .storage_config import StorageError, require
from .storage_targets import resolve_target

HOUR = 3600_000
ACTIONS = ("init", "list", "test", "check", "backup", "restore", "prune-preview", "prune")
log = logging.getLogger(__name__)


# Earlier versions stored provider names even for errors from other backends.
_LEGACY_ERRORS = {
    "B2_CONFIG": "repository.config",
    "B2_SECRET": "repository.secret",
    "B2_UNINITIALIZED": "repository.uninitialized",
    "B2_LOCKED": "repository.locked",
    "B2_PASSWORD": "repository.password",
    "B2_SNAPSHOT": "repository.snapshot",
    "B2_LIMIT": "repository.limit",
    "b2.invalid": "storage.invalidEntry",
    "b2.failed": "storage.failed",
    "b2.unavailable": "storage.unavailable",
    "b2.busy": "storage.busy",
    "b2.inUse": "storage.entryInUse",
    "b2.secret": "storage.secret",
    "b2.password": "storage.jobPassword",
    "b2.overlap": "storage.overlap",
    "b2.previewChanged": "storage.previewChanged",
}


def _previous(db, job):
    return dict(db.execute("SELECT * FROM b2_status WHERE target=%s", (config.target(job),)).fetchone() or {})


def _digest(value):
    return hashlib.sha256(json.dumps(value).encode()).digest()


def _label(job_id):
    # pg_stat_activity is cluster-visible. Expose neither job names nor user identity.
    return "usage-counter:" + _digest(job_id).hex()[:32] + ":"


class Service:
    def __init__(self, dsn, data_dir, limit, vault):
        self.dsn = dsn
        self.data_dir = data_dir
        self.limit = limit
        self.vault = vault

    def status(self, db, *, owner=""):
        result = config.jobs(db)
        states = {
            row["target"]: dict(row)
            for row in db.execute(
                "SELECT * FROM b2_status WHERE target = ANY(%s)", ([config.target(j) for j in result],)
            )
        }
        now = now_ms()
        for job in result:
            previous = states.get(config.target(job), {})
            last = previous.get("last_success")
            attempt = previous.get("last_attempt")
            interval = job["intervalHours"] if job["enabled"] else 0
            due = last + interval * HOUR if last is not None else 0
            next_run = max(due, (attempt if attempt is not None else -HOUR) + HOUR)
            error = previous.get("error")
            label = _label(job["id"])
            job.update(
                lastSuccess=last,
                nextRun=(next_run or now) if interval else None,
                lastAction=previous.get("action"),
                lastAt=previous.get("finished"),
                lastError=_LEGACY_ERRORS.get(error, error),
                overdue=bool(interval and (attempt is not None if last is None else now > due + HOUR)),
                busy=owner.removeprefix(label) if owner.startswith(label) else None,
            )
        return result

    def tick(self, db):
        jobs = self.status(db)
        now = now_ms()
        due = [j for j in jobs if j["nextRun"] is not None and j["nextRun"] <= now]
        if due:
            job = min(due, key=lambda j: j["nextRun"])

            def check_session():
                # Never start an upload or automatic prune after losing the operation lock on failover.
                require(db.execute("SELECT NOT pg_is_in_recovery()").fetchone()[0], "storage.busy")

            self.run(db, job, "backup", {}, authorize=check_session)

    def _repository(self, db, job):
        require(config.valid_prefix(job["prefix"]) and config.JOB_ID.fullmatch(job["id"]), "repository.config")
        require(job["enabled"], "storage.disabled")
        _, settings = resolve_target(db, self.vault, job["storageId"])
        require(settings["provider"] == job["provider"], "repository.config")
        password = self.vault.password(db, job["id"])
        # Retain the native repository layout for existing Backblaze snapshots.
        if settings["provider"] == "b2":
            require(
                settings["region"] == job["region"] and settings["bucket"] == job["bucket"], "repository.config"
            )
            return Restic(job, settings["accessKeyId"], settings["secretAccessKey"], password)
        return Restic(job, None, None, password, objects=Objects(settings, job["prefix"]))

    def run(self, db, job, action, body, actor=None, authorize=lambda: None, *, reviewer=None):
        require(action in ACTIONS)
        job_id = job["id"]
        previous = _previous(db, job)
        success = previous.get("last_success")
        db.execute("SELECT set_config('application_name',%s,false)", (_label(job_id) + action,))
        error = None
        try:
            repository = self._repository(db, job)
            if action == "init":
                authorize()
                repository.init()
            elif action == "list":
                return {"snapshots": repository.list()}
            elif action in ("test", "check"):
                repository.check(action == "check")
            elif action == "backup":
                from .archive import create_snapshot

                with TemporaryDirectory(prefix=".backup-stage-", dir=self.data_dir) as directory:
                    create_snapshot(self.dsn, directory)
                    authorize()
                    snapshot = repository.backup(directory)
                repository.check()
                require(any(row["id"] == snapshot for row in repository.list()), "repository.snapshot")
                success = now_ms()
                if job["autoPrune"]:
                    ids = repository.prune()
                    require(snapshot not in ids, "repository.snapshot")
                    if ids:
                        repository.prune(ids, authorize)
            elif action == "restore":
                from .archive import ledger

                snapshot = body.get("snapshotId")
                require(isinstance(snapshot, str) and SNAPSHOT.fullmatch(snapshot))
                with TemporaryDirectory(prefix=".backup-stage-", dir=self.data_dir) as directory:
                    repository.restore(snapshot, directory)
                    authorize()
                    return ledger(staging_file(directory, existing=True), self.limit)
            elif action == "prune-preview":
                ids = repository.prune()
                preview = uuid4().hex
                db.execute(
                    """INSERT INTO backup_prune_previews VALUES (%s,%s,%s,%s,%s)
                       ON CONFLICT (job_id) DO UPDATE SET preview_hash=excluded.preview_hash,
                       reviewer_hash=excluded.reviewer_hash, expires_at=excluded.expires_at,
                       snapshots=excluded.snapshots""",
                    (job_id, _digest(preview), _digest(reviewer), now_ms() + HOUR // 4, ids),
                )
                return {"ids": ids, "previewId": preview}
            elif action == "prune":
                require(reviewer is not None and body.get("confirm") == "prune", "storage.previewChanged")
                # Consume the exact plan before the remote operation, even if the request later fails.
                plan = db.execute(
                    """DELETE FROM backup_prune_previews WHERE job_id=%s AND preview_hash=%s
                       AND reviewer_hash=%s AND expires_at>%s RETURNING snapshots""",
                    (job_id, _digest(body.get("previewId")), _digest(reviewer), now_ms()),
                ).fetchone()
                require(plan, "storage.previewChanged")
                repository.prune(plan[0], authorize)
            return {"ok": True}
        except ApiError as failure:
            error = failure.code
            raise
        except Exception as failure:
            error = str(failure) if isinstance(failure, StorageError) else "storage.failed"
            raise
        finally:
            if action not in ("list", "prune-preview") or error:
                at = now_ms()
                attempt = at if action == "backup" else previous.get("last_attempt")
                db.execute(
                    """INSERT INTO b2_status VALUES (%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (target) DO UPDATE SET last_success=excluded.last_success,
                      last_attempt=excluded.last_attempt, action=excluded.action, finished=excluded.finished,
                      error=excluded.error""",
                    (config.target(job), success, attempt, action, at, error),
                )
                log.log(
                    logging.WARNING if error else logging.INFO,
                    json.dumps(
                        {
                            "event": "backup.job",
                            "provider": job["provider"],
                            "job": job_id,
                            "action": action,
                            "actor": actor,
                            "at": at,
                            "lastSuccess": success,
                            "error": error,
                        }
                    ),
                )
