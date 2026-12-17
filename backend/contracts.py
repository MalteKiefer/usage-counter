"""Private contract attachments and reviewable OCR proposals."""

import hashlib
import logging
import re
import shutil
from typing import Annotated

from fastapi import APIRouter, Body, Request, Response
from pydantic import BaseModel

from . import ocr_queue as queue
from .backup import encode, iso_utc
from .core import fail, generation, require_access, transaction
from .rules import ID, is_tank

router = APIRouter(prefix="/api/meters/{id}/contract-document", tags=["Contract documents"])
MAX_PDF = 2 * 1024**2


class Metadata(BaseModel):
    size: int
    uploadedAt: str


class DocumentStatus(BaseModel):
    document: Metadata | None


def is_pdf(pdf: bytes) -> bool:
    return bool(
        14 < len(pdf) <= MAX_PDF
        and re.match(rb"%PDF-(?:1\.[0-7]|2\.0)[\r\n]", pdf)
        and re.search(rb"%%EOF[\x00\t\n\f\r ]*$", pdf[-1024:])
    )


def check_capacity(request, size, *, replacing=None):
    legacy, library = request.state.db.execute(
        """
        SELECT (SELECT COALESCE(sum(octet_length(pdf)),0) FROM contract_documents WHERE meter_id<>%s),
               (SELECT COALESCE(sum(octet_length(pdf)),0) FROM documents)
        """,
        (replacing or 0,),
    ).fetchone()
    if (
        replacing and legacy + size > 8 * 1024**2
    ) or legacy + library + size > request.app.state.config.backup_limit // 2:
        fail(413, "contractDocument.capacity")


def target(request, id, *, metadata_only=False):
    require_access(request, "meter", id, "manager")
    row = request.state.db.execute(
        """SELECT m.id,m.kind,m.tank_size,d.uploaded_at,octet_length(d.pdf) AS size,
                  CASE WHEN %s THEN NULL ELSE d.pdf END AS pdf
        FROM meters m LEFT JOIN contract_documents d ON d.meter_id=m.id
        WHERE m.id=%s AND m.sub_of IS NULL""",
        (metadata_only, id),
    ).fetchone()
    if not row:
        fail(404, "not_found")
    return row


def job_path(request, row):
    root = request.app.state.config.ocr_spool
    if not root or is_tank(row) or not row["pdf"]:
        return None
    data = [generation(request.state.db), row["id"], row["kind"], row["uploaded_at"]]
    digest = hashlib.sha256(encode(data) + row["pdf"]).hexdigest()
    name = digest + "-" + row["kind"]
    if not queue.NAME.fullmatch(name):
        raise ValueError("Invalid job name")
    return root / name


def accepts_ocr_revision(db, meter_id, revision):
    if not db.request or not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{64}", revision):
        return False
    try:
        job = job_path(db.request, target(db.request, meter_id))
        return bool(job and job.name[:64] == revision and queue.status(job)["state"] == "ready")
    except OSError, ValueError:
        return False


def discard(job):
    if job:
        try:
            shutil.rmtree(job)
        except FileNotFoundError:
            pass
        except OSError:
            logging.getLogger(__name__).warning("ocr.discard_failed")


@router.get("/status", response_model=DocumentStatus)
def contract_status(request: Request, id: ID):
    row = target(request, id, metadata_only=True)
    return {"document": {"size": row["size"], "uploadedAt": row["uploaded_at"]} if row["size"] else None}


@router.head("", response_class=Response, operation_id="contracts_document_headers")
@router.get(
    "",
    response_class=Response,
    responses={200: {"content": {"application/pdf": {"schema": {"type": "string", "format": "binary"}}}}},
)
def download_contract(request: Request, id: ID):
    doc = target(request, id, metadata_only=request.method == "HEAD")
    if not doc["size"]:
        fail(404, "not_found")
    return Response(
        doc["pdf"] or b"",
        media_type="application/pdf",
        headers={
            "Content-Length": str(doc["size"]),
            "Content-Disposition": 'attachment; filename="contract.pdf"',
            "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
        },
    )


@router.put("", response_model=DocumentStatus)
def upload_contract(request: Request, id: ID, pdf: Annotated[bytes, Body(media_type="application/pdf")]):
    """Replace the PDF for one main meter. Maximum 2 MiB. This never updates the tariff."""
    db = request.state.db
    with transaction(db):
        previous = job_path(request, target(request, id))
        if not is_pdf(pdf):
            fail(422, "contractDocument.invalid")
        check_capacity(request, len(pdf), replacing=id)
        now = iso_utc()
        db.execute(
            """INSERT INTO contract_documents(meter_id,uploaded_at,pdf) VALUES (%s,%s,%s)
          ON CONFLICT(meter_id) DO UPDATE SET uploaded_at=excluded.uploaded_at,pdf=excluded.pdf""",
            (id, now, pdf),
        )
    discard(previous)
    return {"document": {"size": len(pdf), "uploadedAt": now}}


@router.delete("", status_code=204)
def delete_contract(request: Request, id: ID):
    db = request.state.db
    with transaction(db):
        previous = job_path(request, target(request, id))
        db.execute("DELETE FROM contract_documents WHERE meter_id=%s", (id,))
    discard(previous)
    return Response(status_code=204)


def proposal(request, id, start=False):
    row = target(request, id)
    if not request.app.state.config.ocr_spool or is_tank(row):
        return {"state": "disabled"}
    job = job_path(request, row)
    if not job:
        fail(404, "not_found")
    try:
        value = queue.enqueue(job, row["pdf"]) if start else queue.status(job)
    except ValueError, OSError:
        fail(503, "ocr.unavailable")
    if not value:
        fail(429, "ocr.busy")
    return value if value["state"] == "idle" else {**value, "revision": job.name[:64]}


@router.get("/ocr", response_model=queue.Status, response_model_exclude_none=True)
def ocr_status(request: Request, id: ID):
    """Poll for a local proposal. Treat excerpts as untrusted text and review before applying."""
    return proposal(request, id)


@router.post(
    "/ocr", response_model=queue.Status, response_model_exclude_none=True, responses={202: {"model": queue.Status}}
)
def analyze_contract(request: Request, id: ID, response: Response):
    """Queue OCR. Confirm reviewed fields separately on the tariff endpoint with ocrRevision."""
    with transaction(request.state.db):
        value = proposal(request, id, True)
    if value["state"] == "pending":
        response.status_code = 202
    return value
