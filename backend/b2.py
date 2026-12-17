"""Encrypted backup jobs across B2 and shared storage destinations."""

import logging
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Literal

import psycopg
from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from . import b2_config as config
from .auth import review_principal
from .b2_config import require, text
from .b2_jobs import Service
from .b2_provider import Provider
from .b2_restic import B2Error
from .backup import Archive
from .core import ApiError, audit, fail, reauthorize, require_admin, transaction
from .db import connect
from .storage_targets import Identifier, TargetInfo
from .storage_targets import Provider as StorageProvider

router = APIRouter(prefix="/api/admin/b2", tags=["Encrypted backups"])
logger = logging.getLogger(__name__)
OPERATION_ERRORS = (KeyError, IndexError, ValueError, TypeError, OSError, psycopg.Error, B2Error)


def setup(app, db, env):
    settings = app.state.config
    key = env.get("B2_MASTER_KEY_FILE") or str(Path(settings.data_dir) / "usage.b2.key")
    if not Path(key).is_absolute():
        raise ValueError("B2_MASTER_KEY_FILE must be an absolute path")
    vault = config.Vault(key)
    try:
        with transaction(db):
            config.import_legacy(db, vault, env.get("B2_JOBS_FILE"))
    except OPERATION_ERRORS:
        raise ValueError("Cannot migrate B2_JOBS_FILE. Check the job list, mounted secrets and B2 key.") from None
    app.state.b2 = Service(settings.database_url, settings.data_dir, settings.backup_limit, vault)


def tick(app):
    service = app.state.b2
    if service is None or not app.state.recovery_lock.acquire(blocking=False):
        return
    try:
        with closing(connect(service.dsn)) as db:
            service.tick(db)
    except OPERATION_ERRORS + (ApiError,):
        logger.warning("backup.schedule_failed")
    finally:
        app.state.recovery_lock.release()


class Input(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class AccountEdit(Input):
    name: str
    keyId: SecretStr | None = None
    applicationKey: SecretStr | None = None


class AccountCreate(AccountEdit):
    keyId: SecretStr
    applicationKey: SecretStr


class BucketCreate(Input):
    accountId: str
    name: str
    label: str | None = None
    mode: Literal["register", "create"] = "register"
    confirm: Literal["create"] | None = None


class BucketEdit(Input):
    label: str


class JobEdit(Input):
    intervalHours: int = 0
    keepLast: int = 7
    keepDaily: int = 7
    keepWeekly: int = 4
    keepMonthly: int = 12
    autoPrune: bool = False
    password: SecretStr | None = None


class JobCreate(JobEdit):
    """Choose one registered B2 bucket or one enabled storage target. The repository path must be dedicated."""

    model_config = ConfigDict(
        json_schema_extra={
            "oneOf": [
                {"required": [key], "properties": {key: {"type": "string"}, other: {"type": "null"}}}
                for key, other in (("storageId", "bucketId"), ("bucketId", "storageId"))
            ]
        }
    )
    id: str
    bucketId: Identifier | None = None
    storageId: Identifier | None = None
    prefix: str
    password: SecretStr


class RestoreSelection(Input):
    snapshotId: str = Field(pattern=r"^[a-f0-9]{64}$")


class PruneConfirmation(Input):
    previewId: str
    confirm: Literal["prune"]


class Done(BaseModel):
    ok: bool


class Created(Done):
    id: str


class Snapshot(BaseModel):
    id: str
    time: str


class SnapshotList(BaseModel):
    snapshots: list[Snapshot]


class PrunePlan(BaseModel):
    ids: list[str]
    previewId: str


class Account(BaseModel):
    id: str
    name: str
    region: str


class Bucket(BucketEdit):
    id: str
    accountId: str
    name: str


class Job(BaseModel):
    id: str
    tenant: str
    accountId: str | None
    bucketId: str | None
    storageId: Identifier | None
    storageName: str | None
    provider: StorageProvider
    enabled: bool
    bucket: str
    bucketLabel: str
    region: str
    prefix: str
    intervalHours: int
    keepLast: int
    keepDaily: int
    keepWeekly: int
    keepMonthly: int
    autoPrune: bool
    lastSuccess: int | None
    nextRun: int | None
    lastAction: str | None
    lastAt: int | None
    lastError: str | None
    overdue: bool
    busy: str | None


class BackupTarget(TargetInfo):
    enabled: bool
    prefix: str


class Status(BaseModel):
    available: bool = True
    busy: bool
    accounts: list[Account]
    buckets: list[Bucket]
    jobs: list[Job]
    targets: list[BackupTarget] = []


def _admin(request):
    require_admin(request, named=True)
    service = request.app.state.b2
    if service is None:
        fail(503, "b2.unavailable")
    return service


def _recheck(request):
    reauthorize(request)
    require_admin(request, named=True)


@contextmanager
def _operation(request):
    service = _admin(request)
    lock = request.app.state.recovery_lock
    if not lock.acquire(blocking=False):
        fail(429, "b2.busy")
    try:
        yield request.state.db, service
        _recheck(request)
    except ApiError:
        raise
    except B2Error as exc:
        code = str(exc)
        if code.startswith("B2_"):
            fail(502, "b2.failed")
        if code in ("b2.previewChanged", "b2.overlap", "b2.inUse", "storage.disabled"):
            fail(409, code)
        fail(502 if code in ("b2.failed", "b2.provider", "b2.providerAuth") else 422, code)
    except psycopg.IntegrityError:
        fail(409, "b2.inUse")
    except OPERATION_ERRORS:
        logger.warning("backup.operation_failed")
        fail(502, "b2.failed")
    finally:
        lock.release()


def _changed(request, service, action):
    require_admin(request, named=True)
    service.plans.clear()
    audit(request, "b2." + action)
    return {"ok": True}


def _provider(db, service, account_id):
    values = service.vault.account(db, account_id)
    region = db.execute("SELECT region FROM b2_accounts WHERE id=%s", (account_id,)).fetchone()[0]
    return Provider(*values, expected_region=region)


def _job(db, job_id):
    job = next((job for job in config.jobs(db) if job["id"] == job_id), None)
    require(job)
    return job


@router.get("", response_model=Status)
def status(request: Request):
    """List local accounts, destinations and job health without keys or passwords."""
    if request.app.state.config.auth.enabled and not request.app.state.config.auth.admin_emails:
        require_admin(request)
        return {"available": False, "busy": False, "accounts": [], "buckets": [], "jobs": []}
    service = _admin(request)
    db = request.state.db
    return {
        "busy": request.app.state.recovery_lock.locked(),
        "accounts": [dict(row) for row in db.execute("SELECT id,name,region FROM b2_accounts ORDER BY name,id")],
        "buckets": [
            dict(row)
            for row in db.execute(
                'SELECT id,name,label,account_id AS "accountId" FROM b2_buckets ORDER BY label,id'
            )
        ],
        "targets": [
            dict(row)
            for row in db.execute(
                "SELECT id,name,provider,enabled,prefix FROM storage_targets ORDER BY lower(name)"
            )
        ],
        "jobs": service.status(db),
    }


@router.post("/accounts", response_model=Created)
def add_account(request: Request, body: AccountCreate):
    """Verify application credentials with Backblaze and register them locally."""
    with _operation(request) as (db, service):
        name = text(body.name)
        keys = (body.keyId.get_secret_value(), body.applicationKey.get_secret_value())
        provider = Provider(*keys)
        with transaction(db):
            account_id = config.add_account(db, service.vault, name, provider.region, keys, provider.account_id)
            return {**_changed(request, service, "account.create"), "id": account_id}


@router.put("/accounts/{account_id}", response_model=Done)
def edit_account(request: Request, account_id: str, body: AccountEdit):
    """Rename an account or rotate both credentials without switching tenant."""
    with _operation(request) as (db, service):
        previous = service.vault.account(db, account_id)
        keys = None
        if body.keyId is not None or body.applicationKey is not None:
            require(body.keyId is not None and body.applicationKey is not None)
            keys = (body.keyId.get_secret_value(), body.applicationKey.get_secret_value())
            region = db.execute("SELECT region FROM b2_accounts WHERE id=%s", (account_id,)).fetchone()[0]
            provider = Provider(*keys, previous[2], region)
            for row in db.execute("SELECT name FROM b2_buckets WHERE account_id=%s", (account_id,)):
                provider.verify(row[0])
        with transaction(db):
            if keys:
                blob = service.vault.seal(db, "account:" + account_id, [*keys, provider.account_id])
                db.execute("UPDATE b2_accounts SET credentials=%s WHERE id=%s", (blob, account_id))
            db.execute("UPDATE b2_accounts SET name=%s WHERE id=%s", (text(body.name), account_id))
            return _changed(request, service, "account.update")


@router.post("/accounts/{account_id}/test", response_model=Done)
def test_account(request: Request, account_id: str):
    with _operation(request) as (db, service):
        _provider(db, service, account_id)
        return {"ok": True}


class PrivateBuckets(BaseModel):
    buckets: list[str]


@router.get("/accounts/{account_id}/buckets", response_model=PrivateBuckets)
def list_buckets(request: Request, account_id: str):
    """List private S3 compatible buckets accessible to this application key."""
    with _operation(request) as (db, service):
        return {"buckets": _provider(db, service, account_id).private_buckets()}


@router.post("/buckets", response_model=Created)
def add_bucket(request: Request, body: BucketCreate):
    """Register a private bucket, optionally creating it with explicit confirmation."""
    with _operation(request) as (db, service):
        require(config.valid_bucket(body.name))
        label = text(body.label if body.label is not None else body.name)
        require(
            not db.execute(
                "SELECT 1 FROM b2_buckets WHERE account_id=%s AND name=%s", (body.accountId, body.name)
            ).fetchone(),
            "b2.inUse",
        )
        require(db.execute("SELECT count(*) FROM b2_buckets").fetchone()[0] < 256)
        provider = _provider(db, service, body.accountId)
        if body.mode == "create":
            require(body.confirm == "create")
            _recheck(request)
            provider.create_private(body.name)
        else:
            provider.verify(body.name)
        with transaction(db):
            bucket_id = config.add_bucket(db, body.accountId, body.name, label)
            return {**_changed(request, service, "bucket.create"), "id": bucket_id}


@router.put("/buckets/{bucket_id}", response_model=Done)
def edit_bucket(request: Request, bucket_id: str, body: BucketEdit):
    """Edit a local display label. The provider bucket name is permanent."""
    with _operation(request) as (db, service), transaction(db):
        require(db.execute("UPDATE b2_buckets SET label=%s WHERE id=%s", (text(body.label), bucket_id)).rowcount)
        return _changed(request, service, "bucket.update")


@router.post("/buckets/{bucket_id}/test", response_model=Done)
def test_bucket(request: Request, bucket_id: str):
    with _operation(request) as (db, service):
        row = db.execute("SELECT account_id,name FROM b2_buckets WHERE id=%s", (bucket_id,)).fetchone()
        require(row)
        _provider(db, service, row[0]).verify(row[1])
        return {"ok": True}


def _save(request, body, job_id=None):
    with _operation(request) as (db, service), transaction(db):
        values = body.model_dump(exclude_unset=job_id is not None)
        if "password" in values:
            require(body.password is not None, "b2.password")
            values["password"] = body.password.get_secret_value()
        current = _job(db, job_id) if job_id is not None else None
        identifier = config.save_job(db, service.vault, values, current)
        return {**_changed(request, service, "job.update" if current else "job.create"), "id": identifier}


@router.post("/jobs", response_model=Created)
def add_job(request: Request, body: JobCreate):
    """Register a repository. Use init once for a new, empty prefix."""
    return _save(request, body)


@router.put("/jobs/{job_id}", response_model=Created)
def edit_job(request: Request, job_id: str, body: JobEdit):
    """Adjust retention, schedule or the local copy of the repository password."""
    return _save(request, body, job_id)


@router.delete("/{resource}/{identifier}", response_model=Done)
def unregister(request: Request, resource: Literal["accounts", "buckets", "jobs"], identifier: str):
    """Unregister locally. Never delete a provider bucket or remote repository."""
    with _operation(request) as (db, service), transaction(db):
        if resource == "jobs":
            db.execute("DELETE FROM b2_status WHERE target=%s", (config.target(_job(db, identifier)),))
        table = {"accounts": "b2_accounts", "buckets": "b2_buckets", "jobs": "b2_jobs"}[resource]
        require(db.execute(f"DELETE FROM {table} WHERE id=%s", (identifier,)).rowcount)
        return _changed(request, service, resource + ".remove")


def _operate(request, job_id, action, body=None):
    with _operation(request) as (db, service):
        result = service.run(
            db,
            _job(db, job_id),
            action,
            body.model_dump() if body else {},
            request.state.user["id"],
            lambda: _recheck(request),
            reviewer=review_principal(request),
        )
        if action == "restore":
            return Response(content=result, media_type="application/json")
        return result


@router.post("/{job_id}/init", response_model=Done)
def init_repository(request: Request, job_id: str):
    """Initialize an empty repository once. Existing repositories must use their original password."""
    return _operate(request, job_id, "init")


@router.post("/{job_id}/test", response_model=Done)
def test_repository(request: Request, job_id: str):
    """Check repository access and metadata without a full data download."""
    return _operate(request, job_id, "test")


@router.post("/{job_id}/check", response_model=Done)
def check_repository(request: Request, job_id: str):
    """Read and verify all encrypted data. Provider transfer charges may apply."""
    return _operate(request, job_id, "check")


@router.post("/{job_id}/backup", response_model=Done)
def run_backup(request: Request, job_id: str):
    """Upload a consistent snapshot, verify it and enforce automatic retention if enabled."""
    return _operate(request, job_id, "backup")


@router.post("/{job_id}/list", response_model=SnapshotList)
def list_snapshots(request: Request, job_id: str):
    """List only this job's snapshots, most recent first."""
    return _operate(request, job_id, "list")


@router.post("/{job_id}/restore", response_model=Archive)
def preview_snapshot(request: Request, job_id: str, body: RestoreSelection):
    """Extract the verified ledger for /api/restore/preview. Does not replace any data."""
    return _operate(request, job_id, "restore", body)


@router.post("/{job_id}/prune-preview", response_model=PrunePlan)
def preview_prune(request: Request, job_id: str):
    """Review exact removals. The single-use preview expires after 15 minutes."""
    return _operate(request, job_id, "prune-preview")


@router.post("/{job_id}/prune", response_model=Done)
def prune_repository(request: Request, job_id: str, body: PruneConfirmation):
    """Permanently remove only the snapshots reviewed by this administrator if the plan is unchanged."""
    return _operate(request, job_id, "prune", body)
