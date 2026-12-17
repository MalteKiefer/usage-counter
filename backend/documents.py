"""Manager-only document library and atomic posting of reviewed invoices and deliveries."""

import hashlib
import hmac
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import uuid4

from fastapi import APIRouter, Form, Request, Response, UploadFile
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict

from . import contracts, ledger, ocr_queue, storage_targets
from .core import audit, fail, now_ms, reauthorize, require_access, transaction
from .document_review import Review, apply_review, document_proposal, validate_ocr_revision
from .rules import ID
from .storage_targets import Identifier, TargetInfo

router = APIRouter(prefix="/api", tags=["Documents"])
Kind = Literal["invoice", "contract", "refill"]
METADATA = """SELECT d.id,d.meter_id,d.filename,d.kind,d.created_at,octet_length(d.pdf) AS size,
              d.storage_id,t.name AS storage_name,d.remote_key,d.digest,d.review,d.applied_at"""
SOURCE = " FROM documents d LEFT JOIN storage_targets t ON t.id=d.storage_id"


class Document(BaseModel):
    id: Identifier
    kind: Kind
    filename: str
    size: int
    createdAt: int
    storageId: Identifier | None
    storageName: str | None
    provider: str | None
    appliedAt: int | None
    review: Review | None


class Library(BaseModel):
    documents: list[Document]
    targets: list[TargetInfo]


class Store(BaseModel):
    model_config = ConfigDict(extra="forbid")
    storageId: Identifier


def valid_filename(name):
    return (
        isinstance(name, str)
        and 4 < len(name) <= 150
        and name.isprintable()
        and name == name.strip()
        and name.lower().endswith(".pdf")
        and not any(c in name for c in "/\\:")
    )


def _metadata(row):
    return {
        "id": row["id"],
        "filename": row["filename"],
        "kind": row["kind"],
        "size": row["size"],
        "createdAt": row["created_at"],
        "storageId": row["storage_id"],
        "storageName": row["storage_name"],
        "appliedAt": row["applied_at"],
        "review": row["review"],
        "provider": (row["review"] or {}).get("provider"),
    }


def _meter(request, id):
    require_access(request, "meter", id, "manager")
    meter = ledger.get_meter(request.state.db, id)
    if meter["sub_of"] is not None:
        fail(404, "not_found")
    return meter


def _row(request, id, *, pdf=False):
    db = request.state.db
    ref = db.execute("SELECT meter_id FROM documents WHERE id=%s", (id,)).fetchone()
    if not ref:
        fail(404, "not_found")
    meter = _meter(request, ref[0])
    row = db.execute(
        METADATA + (", d.pdf" if pdf else "") + SOURCE + " WHERE d.id=%s AND d.meter_id=%s", (id, ref[0])
    ).fetchone()
    if not row:
        fail(404, "not_found")
    return meter, row


def _configured(request):
    auth = request.app.state.config.auth
    return auth.enabled and bool(auth.admin_emails)


@router.get("/meters/{id}/documents", response_model=Library)
def library(request: Request, id: ID):
    """List documents and available destinations without credentials or PDF contents."""
    _meter(request, id)
    db = request.state.db
    targets = (
        [
            dict(row)
            for row in db.execute(
                "SELECT id,name,provider FROM storage_targets WHERE enabled ORDER BY lower(name)"
            )
        ]
        if _configured(request)
        else []
    )
    docs = db.execute(METADATA + SOURCE + " WHERE d.meter_id=%s ORDER BY d.created_at DESC,d.id", (id,))
    return {"documents": [_metadata(row) for row in docs], "targets": targets}


def _preflight(request, id, digest, size):
    meter = _meter(request, id)
    db = request.state.db
    if db.execute("SELECT 1 FROM documents WHERE meter_id=%s AND digest=%s", (id, digest)).fetchone():
        fail(409, "document.duplicate")
    contracts.check_capacity(request, size)
    return meter


def _copy(request, id, storage_id, pdf):
    if not _configured(request):
        fail(403, "auth.adminRequired")
    return storage_targets.upload(request, id, storage_id, pdf)


@router.post("/meters/{id}/documents", response_model=Document, status_code=201)
def upload(
    request: Request,
    id: ID,
    file: UploadFile,
    kind: Annotated[Kind, Form()],
    storageId: Annotated[Identifier | None, Form()] = None,
):
    """Keep the original in PostgreSQL. Optionally upload and verify an encrypted copy. No ledger changes."""
    if file.content_type != "application/pdf" or not valid_filename(file.filename):
        fail(422, "document.invalid")
    pdf = file.file.read(contracts.MAX_PDF + 1)
    if not contracts.is_pdf(pdf):
        fail(422, "document.invalid")
    digest = hashlib.sha256(pdf).hexdigest()
    doc_id = uuid4().hex
    key = None
    if storageId:
        _preflight(request, id, digest, len(pdf))
        key, previous = _copy(request, doc_id, storageId, pdf)
    with transaction(request.state.db) as db:
        meter = _preflight(request, id, digest, len(pdf))
        if storageId:
            storage_targets.check_target(request, storageId, previous)
        db.execute(
            """INSERT INTO documents(id,meter_id,kind,filename,created_at,pdf,digest,storage_id,remote_key)
                     VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (doc_id, id, kind, file.filename, now_ms(), pdf, digest, storageId, key),
        )
        audit(request, "document.upload", meter["object_id"])
        return _metadata(_row(request, doc_id)[1])


@router.post("/documents/{id}/store", response_model=Document)
def store(request: Request, id: Identifier, body: Store):
    """Add a verified external copy to a local document. Never replace an existing link."""
    _, doc = _row(request, id, pdf=True)
    if doc["storage_id"]:
        fail(409, "storage.inUse")
    key, previous = _copy(request, id, body.storageId, doc["pdf"])
    with transaction(request.state.db) as db:
        meter, current = _row(request, id)
        if current["storage_id"] or current["digest"] != doc["digest"]:
            fail(409, "data.stale")
        storage_targets.check_target(request, body.storageId, previous)
        db.execute("UPDATE documents SET storage_id=%s,remote_key=%s WHERE id=%s", (body.storageId, key, id))
        audit(request, "document.store", meter["object_id"])
        return _metadata(_row(request, id)[1])


@router.get(
    "/documents/{id}/file",
    response_class=Response,
    responses={200: {"content": {"application/pdf": {"schema": {"type": "string", "format": "binary"}}}}},
)
def download(request: Request, id: Identifier, source: Literal["local", "remote"] = "local"):
    """Request the local PDF or explicitly verify and decrypt its remote copy."""
    _, doc = _row(request, id, pdf=source == "local")
    if source == "remote":
        if not _configured(request):
            fail(403, "auth.adminRequired")
        pdf = storage_targets.remote_pdf(request, doc)
        reauthorize(request)
    else:
        pdf = doc["pdf"]
    if not hmac.compare_digest(hashlib.sha256(pdf).hexdigest(), doc["digest"]):
        fail(502, "storage.integrity")
    return Response(
        pdf,
        media_type="application/pdf",
        headers={
            "Content-Disposition": "attachment; filename=\"document.pdf\"; filename*=UTF-8''"
            + quote(doc["filename"], safe=""),
            "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
        },
    )


@router.get("/documents/{id}/ocr", response_model=ocr_queue.Status, response_model_exclude_none=True)
def status(request: Request, id: Identifier):
    meter, row = _row(request, id, pdf=True)
    return document_proposal(request, meter, id, row["pdf"])


@router.post(
    "/documents/{id}/ocr",
    response_model=ocr_queue.Status,
    response_model_exclude_none=True,
    responses={202: {"model": ocr_queue.Status}},
)
def analyze(request: Request, id: Identifier, response: Response):
    """Queue local OCR. Treat all extracted text as untrusted. Never auto-apply a proposal."""
    with transaction(request.state.db):
        meter, row = _row(request, id, pdf=True)
        proposal = document_proposal(request, meter, id, row["pdf"], start=True)
    if proposal["state"] == "pending":
        response.status_code = 202
    return proposal


@router.post("/documents/{id}/apply", response_model=Document)
def apply(request: Request, id: Identifier, body: Review, time_zone: ledger.BrowserZone = None):
    """Apply one confirmed review. Any tariff or delivery is recorded atomically with the review."""
    with transaction(request.state.db) as db:
        meter, row = _row(request, id, pdf=bool(body.ocrRevision))
        if row["applied_at"] is not None:
            fail(409, "document.applied")
        if (body.refill and row["kind"] == "contract") or (body.tariff and row["kind"] == "refill"):
            fail(422, "document.invalid")
        if body.ocrRevision:
            validate_ocr_revision(request, meter, id, row["pdf"], body.ocrRevision)
        result = apply_review(request, meter["id"], body, time_zone)
        reviewed = body.model_dump(mode="json", exclude_none=True)
        if body.refill:
            reviewed["refill"]["filled_at"] = result["filled_at"]
        db.execute(
            "UPDATE documents SET review=%s,applied_at=%s WHERE id=%s",
            (Jsonb(reviewed), now_ms(), id),
        )
        audit(request, "document.apply", meter["object_id"])
        return _metadata(_row(request, id)[1])
