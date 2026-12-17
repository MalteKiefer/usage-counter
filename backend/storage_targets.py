"""Shared document and backup destinations. Credentials stay in the local vault, separate from portable ledger data."""

import secrets
from contextlib import contextmanager
from typing import Annotated, Literal
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from . import b2_config
from . import document_storage as transport
from .b2_restic import B2Error
from .core import audit, fail, reauthorize, require_admin, transaction

router = APIRouter(prefix="/api/admin/storage", tags=["Storage destinations"])
Identifier = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Provider = Literal["b2", "s3", "sftp", "webdav", "dropbox"]
SECRETS = {
    "accessKeyId",
    "secretAccessKey",
    "sessionToken",
    "password",
    "appKey",
    "appSecret",
    "refreshToken",
    "accessToken",
}
TARGETS = """SELECT t.*, (EXISTS(SELECT 1 FROM documents d WHERE d.storage_id=t.id)
                   OR EXISTS(SELECT 1 FROM b2_jobs j WHERE j.storage_id=t.id)) AS linked FROM storage_targets t"""


class TargetInfo(BaseModel):
    id: Identifier
    name: str
    provider: Provider


class Destination(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(min_length=1, max_length=80)
    provider: Provider
    enabled: bool = True
    config: dict[str, str | int] = Field(
        description=(
            "Optional relative prefix for all providers. For B2 supply a registered bucketId. "
            "For S3 supply bucket, region, accessKeyId and secretAccessKey, optionally endpoint and sessionToken. "
            "For Dropbox supply appKey, appSecret and refreshToken together, or accessToken. "
            "For WebDAV supply endpoint, username and password. For SFTP supply host, hostKey (SHA256 fingerprint), "
            "username and password, optionally port and directory. Omit unchanged credentials on edits."
        )
    )


class Target(TargetInfo):
    enabled: bool
    linked: bool
    config: dict[str, str | int]
    dropboxAuth: Literal["refresh", "access"] | None = None


class Bucket(BaseModel):
    id: str
    name: str
    accountId: str
    label: str


class Overview(BaseModel):
    targets: list[Target]
    buckets: list[Bucket]


@contextmanager
def vault_errors():
    try:
        yield
    except B2Error:
        fail(503, "b2.secret")


def _purpose(id, provider):
    return f"document-target:{id}:{provider}"


def _open(request, row):
    with vault_errors():
        return request.app.state.b2.vault.storage(request.state.db, row)


def _redact(config):
    public = {
        "prefix",
        "bucketId",
        "bucket",
        "region",
        "endpoint",
        "username",
        "host",
        "port",
        "hostKey",
        "directory",
    }
    return {k: v for k, v in config.items() if k in public}


def _public(request, row):
    config = _open(request, row)
    return {
        **{k: row[k] for k in ("id", "name", "provider", "enabled", "linked")},
        "config": _redact(config),
        "dropboxAuth": ("refresh" if "refreshToken" in config else "access")
        if row["provider"] == "dropbox"
        else None,
    }


def _row(request, id):
    row = request.state.db.execute(TARGETS + " WHERE t.id=%s", (id,)).fetchone()
    if not row:
        fail(404, "not_found")
    return row


def _resolve(request, provider, config):
    if "provider" in config:
        fail(422, "storage.invalid")
    if provider != "b2":
        return transport.validate_config({"provider": provider, **config})
    if set(config) - {"bucketId", "prefix"} or not isinstance(config.get("bucketId"), str):
        fail(422, "storage.invalid")
    db = request.state.db
    bucket = db.execute(
        """SELECT b.name, b.account_id, a.region FROM b2_buckets b
                    JOIN b2_accounts a ON b.account_id=a.id WHERE b.id=%s""",
        (config["bucketId"],),
    ).fetchone()
    if not bucket:
        fail(422, "storage.invalid")
    with vault_errors():
        key, secret, _ = request.app.state.b2.vault.account(db, bucket["account_id"])
    resolved = transport.validate_config(
        {
            "provider": "b2",
            "bucket": bucket["name"],
            "region": bucket["region"],
            "accessKeyId": key,
            "secretAccessKey": secret,
            "prefix": config.get("prefix", "usage-documents"),
        }
    )
    return resolved


def _merge(previous, new, provider):
    if provider == "dropbox":
        if "accessToken" in new:
            return new
        if new.keys() & {"appKey", "appSecret", "refreshToken"}:
            return new
    # A host or host key change must never redirect an old credential to a new recipient.
    if any(previous.get(k) != new.get(k) for k in ("endpoint", "host", "port", "hostKey", "region", "username")):
        return new
    if "accessKeyId" in new or "secretAccessKey" in new:
        if not {"accessKeyId", "secretAccessKey"} <= new.keys():
            fail(422, "storage.invalid")
        return new
    return {**{k: v for k, v in previous.items() if k in SECRETS}, **new}


def _save(request, body, current_id=None):
    require_admin(request, named=True)
    lock = request.app.state.recovery_lock
    if not lock.acquire(blocking=False):
        fail(429, "b2.busy")
    try:
        return _save_locked(request, body, current_id)
    finally:
        lock.release()


def _save_locked(request, body, current_id):
    name = body.name.strip()
    if not name or not name.isprintable():
        fail(422, "storage.invalid")
    with transaction(request.state.db) as db, vault_errors():
        require_admin(request, named=True)
        id = current_id or uuid4().hex
        if db.execute(
            "SELECT 1 FROM storage_targets WHERE lower(name)=lower(%s) AND id<>%s", (name, id)
        ).fetchone():
            fail(409, "storage.duplicate")
        config = body.config
        if current_id:
            row = _row(request, id)
            if row["provider"] != body.provider:
                fail(422, "storage.invalid")
            previous = _open(request, row)
            config = _merge(previous, config, body.provider)
        elif db.execute("SELECT count(*) FROM storage_targets").fetchone()[0] >= 64:
            fail(422, "storage.invalid")
        validated = _resolve(request, body.provider, config)
        try:
            b2_config.check_document_location(db, request.app.state.b2.vault, body.provider, validated)
        except B2Error as exc:
            if str(exc) == "b2.overlap":
                fail(409, "b2.overlap")
            raise
        if body.provider == "b2":
            config = {"bucketId": config["bucketId"], "prefix": validated["prefix"]}
        else:
            config = {k: v for k, v in validated.items() if k != "provider"}
        if current_id and row["linked"] and _redact(config) != _redact(previous):
            fail(409, "storage.inUse")
        sealed = request.app.state.b2.vault.seal(db, _purpose(id, body.provider), config)
        db.execute(
            """INSERT INTO storage_targets(id,name,provider,bucket_id,prefix,config,enabled)
                        VALUES (%s,%s,%s,%s,%s,%s,%s)
                        ON CONFLICT(id) DO UPDATE SET name=excluded.name,bucket_id=excluded.bucket_id,
                          prefix=excluded.prefix,config=excluded.config,enabled=excluded.enabled""",
            (id, name, body.provider, config.get("bucketId"), config["prefix"], sealed, body.enabled),
        )
        request.app.state.b2.plans.clear()
        audit(request, "storage.update" if current_id else "storage.create")
        return _public(request, _row(request, id))


@router.get("", response_model=Overview)
def overview(request: Request):
    require_admin(request, named=True)
    db = request.state.db
    return {
        "targets": [_public(request, r) for r in db.execute(TARGETS + " ORDER BY lower(t.name)")],
        "buckets": [
            dict(r)
            for r in db.execute('SELECT id,name,label,account_id AS "accountId" FROM b2_buckets ORDER BY label,id')
        ],
    }


@router.post("", response_model=Target, status_code=201)
def create(request: Request, body: Destination):
    return _save(request, body)


@router.put("/{id}", response_model=Target)
def update(request: Request, id: Identifier, body: Destination):
    return _save(request, body, id)


@router.post("/{id}/test")
def test_connection(request: Request, id: Identifier):
    """Check access without uploading, changing or deleting provider objects."""
    require_admin(request, named=True)
    row = _row(request, id)
    transport.test_storage(_resolve(request, row["provider"], _open(request, row)))
    reauthorize(request)
    require_admin(request, named=True)
    if _row(request, id)["config"] != row["config"]:
        fail(409, "data.stale")
    return {"ok": True}


def _destination(request, id):
    row = _row(request, id)
    if not row["enabled"]:
        fail(409, "storage.disabled")
    return row, _resolve(request, row["provider"], _open(request, row))


def _cipher(request):
    return request.app.state.b2.vault.cipher(request.state.db)


def _aad(id, storage_id):
    return f"usage-counter:document:v1:{storage_id}:{id}".encode()


def upload(request, id, storage_id, pdf):
    row, config = _destination(request, storage_id)
    key = uuid4().hex + ".bin"
    nonce = secrets.token_bytes(12)
    with vault_errors():
        encrypted = nonce + _cipher(request).encrypt(nonce, pdf, _aad(id, storage_id))
    transport.put(config, key, encrypted)
    return key, row["config"]


def check_target(request, id, previous):
    row = _row(request, id)
    if not row["enabled"] or row["config"] != previous:
        fail(409, "data.stale")


def remote_pdf(request, doc):
    if not doc["storage_id"]:
        fail(404, "document.missing")
    row, config = _destination(request, doc["storage_id"])
    encrypted = transport.get(config, doc["remote_key"], doc["size"] + 28)
    check_target(request, doc["storage_id"], row["config"])
    if len(encrypted) != doc["size"] + 28:
        fail(502, "storage.integrity")
    try:
        with vault_errors():
            return _cipher(request).decrypt(encrypted[:12], encrypted[12:], _aad(doc["id"], doc["storage_id"]))
    except InvalidTag:
        fail(502, "storage.integrity")
