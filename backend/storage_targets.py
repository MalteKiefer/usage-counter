"""Shared document and backup destinations. Credentials stay in the local vault, separate from portable ledger data."""

import secrets
from contextlib import contextmanager
from typing import Annotated, Literal
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from . import document_storage as transport
from . import storage_config
from .core import audit, end_read_view, fail, reauthorize, require_admin, transaction
from .db import RECOVERY_LOCK, acquire
from .storage_config import StorageError

router = APIRouter(prefix="/api/admin/storage", tags=["Storage"])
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


class Done(BaseModel):
    ok: bool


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


class Account(BaseModel):
    id: Identifier
    name: str
    region: str


class Bucket(BaseModel):
    id: Identifier
    name: str
    accountId: Identifier
    label: str


class Overview(BaseModel):
    targets: list[Target]
    accounts: list[Account]
    buckets: list[Bucket]


@contextmanager
def vault_errors():
    try:
        yield
    except StorageError:
        fail(503, "storage.secret")


def _purpose(id, provider):
    return f"document-target:{id}:{provider}"


def _vault(request):
    state = request.app.state
    # The separately installed reader through 5.4 passes a small namespace named b2.
    return state.storage.vault if hasattr(state, "storage") else state.b2.vault


def _open(request, row):
    with vault_errors():
        return _vault(request).storage(request.state.db, row)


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


def _resolve(db, vault, provider, config):
    if "provider" in config:
        fail(422, "storage.invalid")
    if provider != "b2":
        return transport.validate_config({"provider": provider, **config})
    if set(config) - {"bucketId", "prefix"} or not isinstance(config.get("bucketId"), str):
        fail(422, "storage.invalid")
    bucket = db.execute(
        """SELECT b.name, b.account_id, a.region FROM b2_buckets b
                    JOIN b2_accounts a ON b.account_id=a.id WHERE b.id=%s""",
        (config["bucketId"],),
    ).fetchone()
    if not bucket:
        fail(422, "storage.invalid")
    key, secret, _ = vault.account(db, bucket["account_id"])
    return transport.validate_config(
        {
            "provider": "b2",
            "bucket": bucket["name"],
            "region": bucket["region"],
            "accessKeyId": key,
            "secretAccessKey": secret,
            "prefix": config.get("prefix", "usage-documents"),
        }
    )


def _merge(previous, new, provider):
    if provider == "dropbox":
        if "accessToken" in new:
            return new
        if new.keys() & {"appKey", "appSecret", "refreshToken"}:
            return new

    # A host or host key change must never redirect an old credential to a new recipient.
    def _field(mapping, key):
        return mapping.get(key, 22) if provider == "sftp" and key == "port" else mapping.get(key)

    if any(
        _field(previous, k) != _field(new, k)
        for k in ("endpoint", "host", "port", "hostKey", "region", "username")
    ):
        return new
    if "accessKeyId" in new or "secretAccessKey" in new:
        if not {"accessKeyId", "secretAccessKey"} <= new.keys():
            fail(422, "storage.invalid")
        return new
    return {**{k: v for k, v in previous.items() if k in SECRETS}, **new}


@contextmanager
def storage_operation(request):
    require_admin(request, named=True)
    if not acquire(request.state.db, RECOVERY_LOCK):
        fail(429, "storage.busy")
    yield request.app.state.storage


def _save(request, body, current_id=None):
    with storage_operation(request), transaction(request.state.db) as db, vault_errors():
        require_admin(request, named=True)
        name = body.name.strip()
        if not name or not name.isprintable():
            fail(422, "storage.invalid")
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
        validated = _resolve(db, _vault(request), body.provider, config)
        try:
            storage_config.check_document_location(db, _vault(request), body.provider, validated)
        except StorageError as exc:
            if str(exc) == "storage.overlap":
                fail(409, "storage.overlap")
            raise
        if body.provider == "b2":
            config = {"bucketId": config["bucketId"], "prefix": validated["prefix"]}
        else:
            config = {k: v for k, v in validated.items() if k != "provider"}
        if current_id and row["linked"] and _redact(config) != _redact(previous):
            fail(409, "storage.inUse")
        sealed = _vault(request).seal(db, _purpose(id, body.provider), config)
        db.execute(
            """INSERT INTO storage_targets(id,name,provider,bucket_id,prefix,config,enabled)
                        VALUES (%s,%s,%s,%s,%s,%s,%s)
                        ON CONFLICT(id) DO UPDATE SET name=excluded.name,bucket_id=excluded.bucket_id,
                          prefix=excluded.prefix,config=excluded.config,enabled=excluded.enabled""",
            (id, name, body.provider, config.get("bucketId"), config["prefix"], sealed, body.enabled),
        )
        db.execute("DELETE FROM backup_prune_previews")
        audit(request, "storage.update" if current_id else "storage.create")
        return _public(request, _row(request, id))


@router.get("", response_model=Overview)
def list_storage_targets(request: Request):
    """Manage storage for document copies and encrypted backup jobs. Credentials are never returned."""
    require_admin(request, named=True)
    db = request.state.db
    return {
        "targets": [_public(request, r) for r in db.execute(TARGETS + " ORDER BY lower(t.name)")],
        "accounts": [dict(row) for row in db.execute("SELECT id,name,region FROM b2_accounts ORDER BY name,id")],
        "buckets": [
            dict(r)
            for r in db.execute('SELECT id,name,label,account_id AS "accountId" FROM b2_buckets ORDER BY label,id')
        ],
    }


@router.post("", response_model=Target, status_code=201)
def create_storage_target(request: Request, body: Destination):
    """Connect a storage destination. Use the returned ID for both document copies and backup jobs."""
    return _save(request, body)


@router.put("/{id}", response_model=Target)
def update_storage_target(request: Request, id: Identifier, body: Destination):
    """Change credentials or availability. Disabling a target suspends all its transfers."""
    return _save(request, body, id)


@router.delete("/{id}", response_model=Done)
def unregister_target(request: Request, id: Identifier):
    """Unregister an unused target locally. Files, repositories and provider accounts stay in place."""
    with storage_operation(request), transaction(request.state.db) as db:
        require_admin(request, named=True)
        if _row(request, id)["linked"]:
            fail(409, "storage.inUse")
        db.execute("DELETE FROM storage_targets WHERE id=%s", (id,))
        db.execute("DELETE FROM backup_prune_previews")
        audit(request, "storage.remove")
        return {"ok": True}


@router.post("/{id}/test", response_model=Done)
def test_connection(request: Request, id: Identifier):
    """Check access without uploading, changing or deleting provider objects."""
    require_admin(request, named=True)
    row = _row(request, id)
    with vault_errors():
        transport.test_storage(_resolve(request.state.db, _vault(request), row["provider"], _open(request, row)))
    reauthorize(request)
    require_admin(request, named=True)
    if _row(request, id)["config"] != row["config"]:
        fail(409, "data.stale")
    return {"ok": True}


def resolve_target(db, vault, storage_id):
    """Use the same enabled target and authenticated location for documents and repositories."""
    row = db.execute("SELECT * FROM storage_targets WHERE id=%s", (storage_id,)).fetchone()
    if not row:
        fail(404, "not_found")
    if not row["enabled"]:
        fail(409, "storage.disabled")
    with vault_errors():
        config = vault.storage(db, row)
        if config["prefix"] != row["prefix"] or config.get("bucketId") != row["bucket_id"]:
            fail(409, "storage.integrity")
        return row, _resolve(db, vault, row["provider"], config)


def _destination(request, id):
    return resolve_target(request.state.db, _vault(request), id)


def _cipher(request):
    return _vault(request).cipher(request.state.db)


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


def check_unchanged(db, id, previous):
    row = db.execute("SELECT config FROM storage_targets WHERE id=%s AND enabled", (id,)).fetchone()
    if not row or row["config"] != previous:
        fail(409, "data.stale")


def check_target(request, id, previous):
    check_unchanged(request.state.db, id, previous)


def remote_pdf(request, doc):
    if not doc["storage_id"]:
        fail(404, "document.missing")
    row, config = _destination(request, doc["storage_id"])
    end_read_view(request)
    encrypted = transport.get(config, doc["remote_key"], doc["size"] + 28)
    check_target(request, doc["storage_id"], row["config"])
    if len(encrypted) != doc["size"] + 28:
        fail(502, "storage.integrity")
    try:
        with vault_errors():
            return _cipher(request).decrypt(encrypted[:12], encrypted[12:], _aad(doc["id"], doc["storage_id"]))
    except InvalidTag:
        fail(502, "storage.integrity")
