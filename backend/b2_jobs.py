"""Serialized scheduled and interactive backup operations."""

import json
import logging
from tempfile import TemporaryDirectory
from uuid import uuid4

from . import b2_config as config
from .b2_config import require
from .b2_restic import SNAPSHOT, B2Error, Restic, staging_file
from .core import now_ms
from .repository_objects import Objects

HOUR = 3600_000
ACTIONS = ("init", "list", "test", "check", "backup", "restore", "prune-preview", "prune")
log = logging.getLogger(__name__)


def _previous(db, job):
    return dict(db.execute("SELECT * FROM b2_status WHERE target=%s", (config.target(job),)).fetchone() or {})


class Service:
    def __init__(self, dsn, data_dir, limit, vault):
        self.dsn = dsn
        self.data_dir = data_dir
        self.limit = limit
        self.vault = vault
        self.active = None
        self.plans = {}

    def status(self, db):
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
            job.update(
                lastSuccess=last,
                nextRun=(next_run or now) if interval else None,
                lastAction=previous.get("action"),
                lastAt=previous.get("finished"),
                lastError=previous.get("error"),
                overdue=bool(interval and (attempt is not None if last is None else now > due + HOUR)),
                busy=self.active[1] if self.active and self.active[0] == job["id"] else None,
            )
        return result

    def tick(self, db):
        jobs = self.status(db)
        now = now_ms()
        due = [j for j in jobs if j["nextRun"] is not None and j["nextRun"] <= now]
        if due:
            job = min(due, key=lambda j: j["nextRun"])
            self.run(db, job, "backup", {})

    def _repository(self, db, job):
        require(config.valid_prefix(job["prefix"]) and config.JOB_ID.fullmatch(job["id"]), "B2_CONFIG")
        require(job["enabled"], "storage.disabled")
        password = self.vault.password(db, job["id"])
        if job["provider"] == "b2":
            require(config.REGION.fullmatch(job["region"]) and config.valid_bucket(job["bucket"]), "B2_CONFIG")
            key_id, key, _ = self.vault.account(db, job["accountId"])
            return Restic(job, key_id, key, password)
        row = db.execute(
            "SELECT id,provider,config FROM storage_targets WHERE id=%s AND enabled", (job["storageId"],)
        ).fetchone()
        require(row and row["provider"] == job["provider"], "storage.disabled")
        settings = self.vault.storage(db, row)
        objects = Objects({"provider": row["provider"], **settings}, job["prefix"])
        return Restic(job, None, None, password, objects=objects)

    def run(self, db, job, action, body, actor=None, authorize=lambda: None, *, reviewer=None):
        require(action in ACTIONS)
        job_id = job["id"]
        previous = _previous(db, job)
        success = previous.get("last_success")
        self.active = (job_id, action)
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

                with TemporaryDirectory(prefix=".b2-stage-", dir=self.data_dir) as directory:
                    create_snapshot(self.dsn, directory)
                    authorize()
                    snapshot = repository.backup(directory)
                repository.check()
                require(any(row["id"] == snapshot for row in repository.list()), "B2_SNAPSHOT")
                success = now_ms()
                if job["autoPrune"]:
                    ids = repository.prune()
                    require(snapshot not in ids, "B2_SNAPSHOT")
                    if ids:
                        repository.prune(ids, authorize)
            elif action == "restore":
                from .archive import ledger

                snapshot = body.get("snapshotId")
                require(isinstance(snapshot, str) and SNAPSHOT.fullmatch(snapshot))
                with TemporaryDirectory(prefix=".b2-stage-", dir=self.data_dir) as directory:
                    repository.restore(snapshot, directory)
                    authorize()
                    return ledger(staging_file(directory, existing=True), self.limit)
            elif action == "prune-preview":
                ids = repository.prune()
                preview = uuid4().hex
                self.plans[job_id] = (preview, reviewer, now_ms() + HOUR // 4, ids)
                return {"ids": ids, "previewId": preview}
            elif action == "prune":
                plan = self.plans.get(job_id)
                require(
                    plan
                    and plan[0] == body.get("previewId")
                    and reviewer is not None
                    and plan[1] == reviewer
                    and now_ms() < plan[2]
                    and body.get("confirm") == "prune",
                    "b2.previewChanged",
                )
                del self.plans[job_id]
                repository.prune(plan[3], authorize)
            return {"ok": True}
        except Exception as failure:
            error = str(failure) if isinstance(failure, B2Error) else "b2.failed"
            raise
        finally:
            self.active = None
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
                            "event": "backup.b2",
                            "job": job_id,
                            "action": action,
                            "actor": actor,
                            "at": at,
                            "lastSuccess": success,
                            "error": error,
                        }
                    ),
                )
