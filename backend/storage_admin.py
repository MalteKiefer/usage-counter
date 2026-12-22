"""Storage provisioning and encrypted backup jobs for shared destinations."""

import logging
import secrets
from contextlib import closing, contextmanager
from typing import Literal

import psycopg
from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from . import storage_config as config
from .auth import review_principal
from .b2_provider import Provider as Backblaze
from .backup import Archive
from .backup_jobs import Service
from .core import ApiError, audit, end_read_view, fail, now_ms, reauthorize, require_admin, transaction
from .db import RECOVERY_LOCK, acquire, connect, recovery_owner
from .storage_config import StorageError, require, text
from .storage_targets import Done, Identifier, TargetInfo, storage_operation
from .storage_targets import Provider as StorageProvider

router = APIRouter(prefix="/api/admin/storage", tags=["Storage"])
logger = logging.getLogger(__name__)
OPERATION_ERRORS = (KeyError, IndexError, ValueError, TypeError, OSError, psycopg.Error, StorageError)


def setup(app, db, env):
    settings = app.state.config
    vault = config.Vault(config.vault_path(env, settings.data_dir))
    if settings.web_ha and not env.get("STORAGE_MASTER_KEY_FILE"):
        raise ValueError("WEB_HA_ENABLED requires a shared STORAGE_MASTER_KEY_FILE")
    try:
        with transaction(db):
            app.state.review_key = vault.review_key(db) if settings.web_ha else secrets.token_bytes(32)
            config.migrate_jobs(db, vault)
            config.import_legacy(db, vault, env.get("B2_JOBS_FILE"))
    except OPERATION_ERRORS:
        raise ValueError("Cannot migrate storage jobs. Check the vault key and any B2_JOBS_FILE import.") from None
    app.state.storage = Service(settings.database_url, settings.data_dir, settings.backup_limit, vault)


def tick(app):
    service = app.state.storage
    if service is None:
        return
    try:
        with closing(connect(service.dsn)) as db:
            db.execute("DELETE FROM backup_prune_previews WHERE expires_at<=%s", (now_ms(),))
            if app.state.config.web_ha:
                db.execute("DELETE FROM request_limits WHERE expires_at<=now()")
            if acquire(db, RECOVERY_LOCK):
                service.tick(db)
    except OPERATION_ERRORS + (ApiError,):
        logger.warning("backup.schedule_failed")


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
    accountId: Identifier
    name: str
    label: str | None = None
    mode: Literal["register", "create"] = "register"
    confirm: Literal["create"] | None = None


class BucketEdit(Input):
    label: str


class JobEdit(Input):
    intervalHours: int = Field(default=0, ge=0, le=8760, description="Zero disables the schedule.")
    keepLast: int = Field(default=7, ge=1, le=10000)
    keepDaily: int = Field(default=7, ge=0, le=10000)
    keepWeekly: int = Field(default=4, ge=0, le=10000)
    keepMonthly: int = Field(default=12, ge=0, le=10000)
    autoPrune: bool = False
    password: SecretStr | None = None


class JobCreate(JobEdit):
    """Select an enabled storage target and a dedicated repository folder outside the document folder."""

    id: str = Field(pattern=f"^{config.JOB_ID.pattern}$")
    storageId: Identifier
    prefix: str = Field(
        min_length=1, max_length=256, description="Repository folder relative to the storage root."
    )
    password: SecretStr = Field(min_length=16, max_length=4096, description="Use a unique repository password.")


class RestoreSelection(Input):
    snapshotId: str = Field(pattern=r"^[a-f0-9]{64}$")


class PruneConfirmation(Input):
    previewId: str
    confirm: Literal["prune"]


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


class Job(BaseModel):
    id: str
    storageId: Identifier
    storageName: str
    provider: StorageProvider
    enabled: bool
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


class BackupJobs(BaseModel):
    available: bool = True
    busy: bool
    jobs: list[Job]
    targets: list[BackupTarget]


def _recheck(request):
    reauthorize(request)
    require_admin(request, named=True)


@contextmanager
def _operation(request):
    try:
        with storage_operation(request) as service:
            yield request.state.db, service
            _recheck(request)
    except ApiError:
        raise
    except StorageError as exc:
        code = str(exc)
        if code.startswith("repository."):
            fail(502, code)
        if code in ("storage.previewChanged", "storage.overlap", "storage.entryInUse", "storage.disabled"):
            fail(409, code)
        fail(502 if code in ("storage.failed", "b2.provider", "b2.providerAuth") else 422, code)
    except psycopg.IntegrityError:
        fail(409, "storage.entryInUse")
    except OPERATION_ERRORS:
        logger.warning("backup.operation_failed")
        fail(502, "storage.failed")


def _changed(request, action):
    require_admin(request, named=True)
    request.state.db.execute("DELETE FROM backup_prune_previews")
    audit(request, "storage." + action)
    return {"ok": True}


def _provider(db, service, account_id):
    values = service.vault.account(db, account_id)
    region = db.execute("SELECT region FROM b2_accounts WHERE id=%s", (account_id,)).fetchone()[0]
    end_read_view(getattr(db, "request", None))
    return Backblaze(*values, expected_region=region)


def _job(db, job_id):
    job = next((job for job in config.jobs(db) if job["id"] == job_id), None)
    require(job)
    return job


@router.get("/jobs", response_model=BackupJobs)
def list_backup_jobs(request: Request):
    """List encrypted backup jobs and their selectable storage targets without connection details."""
    if request.app.state.config.auth.enabled and not request.app.state.config.auth.admin_emails:
        require_admin(request)
        return {"available": False, "busy": False, "jobs": [], "targets": []}
    require_admin(request, named=True)
    service = request.app.state.storage
    db = request.state.db
    owner = recovery_owner(db)
    return {
        "busy": owner is not None,
        "targets": [
            dict(row)
            for row in db.execute(
                "SELECT id,name,provider,enabled,prefix FROM storage_targets ORDER BY lower(name)"
            )
        ],
        "jobs": service.status(db, owner=owner or ""),
    }


@router.post("/accounts", response_model=Created)
def add_account(request: Request, body: AccountCreate):
    """Verify application credentials with Backblaze and register them locally."""
    with _operation(request) as (db, service):
        name = text(body.name)
        keys = (body.keyId.get_secret_value(), body.applicationKey.get_secret_value())
        provider = Backblaze(*keys)
        with transaction(db):
            account_id = config.add_account(db, service.vault, name, provider.region, keys, provider.account_id)
            return {**_changed(request, "account.create"), "id": account_id}


@router.put("/accounts/{account_id}", response_model=Done)
def edit_account(request: Request, account_id: Identifier, body: AccountEdit):
    """Rename an account or rotate both credentials without switching tenant."""
    with _operation(request) as (db, service):
        previous = service.vault.account(db, account_id)
        keys = None
        if body.keyId is not None or body.applicationKey is not None:
            require(body.keyId is not None and body.applicationKey is not None)
            keys = (body.keyId.get_secret_value(), body.applicationKey.get_secret_value())
            region = db.execute("SELECT region FROM b2_accounts WHERE id=%s", (account_id,)).fetchone()[0]
            provider = Backblaze(*keys, previous[2], region)
            for row in db.execute("SELECT name FROM b2_buckets WHERE account_id=%s", (account_id,)):
                provider.verify(row[0])
        with transaction(db):
            if keys:
                blob = service.vault.seal(db, "account:" + account_id, [*keys, provider.account_id])
                db.execute("UPDATE b2_accounts SET credentials=%s WHERE id=%s", (blob, account_id))
            db.execute("UPDATE b2_accounts SET name=%s WHERE id=%s", (text(body.name), account_id))
            return _changed(request, "account.update")


@router.post("/accounts/{account_id}/test", response_model=Done)
def test_account(request: Request, account_id: Identifier):
    with _operation(request) as (db, service):
        _provider(db, service, account_id)
        return {"ok": True}


class PrivateBuckets(BaseModel):
    buckets: list[str]


@router.get("/accounts/{account_id}/buckets", response_model=PrivateBuckets)
def list_buckets(request: Request, account_id: Identifier):
    """List private buckets accessible to this Backblaze application key."""
    with _operation(request) as (db, service):
        return {"buckets": _provider(db, service, account_id).private_buckets()}


@router.post("/buckets", response_model=Created)
def add_bucket(request: Request, body: BucketCreate):
    """Register a private Backblaze bucket for a storage target. Creating a bucket requires confirmation."""
    with _operation(request) as (db, service):
        require(config.valid_bucket(body.name))
        label = text(body.label if body.label is not None else body.name)
        require(
            not db.execute(
                "SELECT 1 FROM b2_buckets WHERE account_id=%s AND name=%s", (body.accountId, body.name)
            ).fetchone(),
            "storage.entryInUse",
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
            return {**_changed(request, "bucket.create"), "id": bucket_id}


@router.put("/buckets/{bucket_id}", response_model=Done)
def edit_bucket(request: Request, bucket_id: Identifier, body: BucketEdit):
    """Edit a local display label. The provider bucket name is permanent."""
    with _operation(request) as (db, _), transaction(db):
        require(db.execute("UPDATE b2_buckets SET label=%s WHERE id=%s", (text(body.label), bucket_id)).rowcount)
        return _changed(request, "bucket.update")


@router.post("/buckets/{bucket_id}/test", response_model=Done)
def test_bucket(request: Request, bucket_id: Identifier):
    with _operation(request) as (db, service):
        row = db.execute("SELECT account_id,name FROM b2_buckets WHERE id=%s", (bucket_id,)).fetchone()
        require(row)
        _provider(db, service, row[0]).verify(row[1])
        return {"ok": True}


def _save(request, body, job_id=None):
    with _operation(request) as (db, service), transaction(db):
        values = body.model_dump(exclude_unset=job_id is not None)
        if "password" in values:
            require(body.password is not None, "storage.jobPassword")
            values["password"] = body.password.get_secret_value()
        current = _job(db, job_id) if job_id is not None else None
        identifier = config.save_job(db, service.vault, values, current)
        return {**_changed(request, "job.update" if current else "job.create"), "id": identifier}


@router.post("/jobs", response_model=Created)
def add_job(request: Request, body: JobCreate):
    """Register a backup job for any storage provider. Use init once for a new, empty folder."""
    return _save(request, body)


@router.put("/jobs/{job_id}", response_model=Created)
def edit_job(request: Request, job_id: str, body: JobEdit):
    """Adjust retention, schedule or the local copy of the repository password."""
    return _save(request, body, job_id)


def _unregister(request, resource, identifier):
    with _operation(request) as (db, _), transaction(db):
        if resource == "jobs":
            db.execute("DELETE FROM b2_status WHERE target=%s", (config.target(_job(db, identifier)),))
        table = {"accounts": "b2_accounts", "buckets": "b2_buckets", "jobs": "b2_jobs"}[resource]
        require(db.execute(f"DELETE FROM {table} WHERE id=%s", (identifier,)).rowcount)
        return _changed(request, resource + ".remove")


@router.delete("/accounts/{account_id}", response_model=Done)
def unregister_account(request: Request, account_id: Identifier):
    """Remove a local account registration once all its bucket registrations are gone."""
    return _unregister(request, "accounts", account_id)


@router.delete("/buckets/{bucket_id}", response_model=Done)
def unregister_bucket(request: Request, bucket_id: Identifier):
    """Remove an unused local registration. The remote bucket stays in place."""
    return _unregister(request, "buckets", bucket_id)


@router.delete("/jobs/{job_id}", response_model=Done)
def unregister_job(request: Request, job_id: str):
    """Unregister a job locally. Its target and remote snapshots stay in place."""
    return _unregister(request, "jobs", job_id)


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


@router.post("/jobs/{job_id}/init", response_model=Done)
def init_repository(request: Request, job_id: str):
    """Initialize an empty repository once. Existing repositories must use their original password."""
    return _operate(request, job_id, "init")


@router.post("/jobs/{job_id}/test", response_model=Done)
def test_repository(request: Request, job_id: str):
    """Check repository access and metadata without a full data download."""
    return _operate(request, job_id, "test")


@router.post("/jobs/{job_id}/check", response_model=Done)
def check_repository(request: Request, job_id: str):
    """Read and verify all encrypted data. Provider transfer charges may apply."""
    return _operate(request, job_id, "check")


@router.post("/jobs/{job_id}/backup", response_model=Done)
def run_backup(request: Request, job_id: str):
    """Upload a consistent snapshot, verify it and enforce automatic retention if enabled."""
    return _operate(request, job_id, "backup")


@router.post("/jobs/{job_id}/list", response_model=SnapshotList)
def list_snapshots(request: Request, job_id: str):
    """List only this job's snapshots, most recent first."""
    return _operate(request, job_id, "list")


@router.post("/jobs/{job_id}/restore", response_model=Archive)
def preview_snapshot(request: Request, job_id: str, body: RestoreSelection):
    """Extract the verified ledger for /api/restore/preview. Does not replace any data."""
    return _operate(request, job_id, "restore", body)


@router.post("/jobs/{job_id}/prune-preview", response_model=PrunePlan)
def preview_prune(request: Request, job_id: str):
    """Review exact removals. The single-use preview expires after 15 minutes."""
    return _operate(request, job_id, "prune-preview")


@router.post("/jobs/{job_id}/prune", response_model=Done)
def prune_repository(request: Request, job_id: str, body: PruneConfirmation):
    """Permanently remove only the snapshots reviewed by this administrator if the plan is unchanged."""
    return _operate(request, job_id, "prune", body)
