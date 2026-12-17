"""Portable ledger archives. Account, privilege and credential tables are never exported."""

import base64
import hashlib
import hmac
import io
import json
import re
import secrets
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Annotated, Literal

import psycopg
from fastapi import APIRouter, Header, Query, Request, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field, RootModel, SkipValidation, ValidationError
from starlette.concurrency import run_in_threadpool

from . import rules
from .auth import review_principal
from .core import audit, fail, generation, now_ms, reauthorize, require_admin, rotate_generation, transaction
from .db import reset_sequences
from .document_review import Review as DocumentReview
from .ledger import (
    LEVEL_COLUMNS,
    METER_COLUMNS,
    READING_COLUMNS,
    REFILL_COLUMNS,
    Level,
    Meter,
    Property,
    ReadingRow,
    Refill,
    audit_grant_removals,
)
from .rules import ID, Problem

router = APIRouter(prefix="/api", tags=["Ledger backup and recovery"])
FORMAT = "usage-counter-backup"
VERSION = 6
MAX_RESTORE_ID = rules.MAX_ID // 2
PREVIEW_KEY = secrets.token_bytes(32)
PREVIEW_LIFETIME = 15 * 60_000
COLUMNS = {
    "objects": "id, name, time_zone",
    "meters": METER_COLUMNS,
    "readings": READING_COLUMNS,
    "refills": REFILL_COLUMNS,
    "tank_levels": LEVEL_COLUMNS,
}


class ContractDocument(BaseModel):
    meter_id: ID
    uploaded_at: str
    pdf_base64: str


class LibraryDocument(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    id: str = Field(pattern=r"^[a-f0-9]{32}$")
    meter_id: ID
    kind: Literal["invoice", "contract", "refill"]
    filename: str
    created_at: int = Field(gt=0, le=253402300799999)
    pdf_base64: str = Field(max_length=4 * ((2 * 1024**2 + 2) // 3))
    review: DocumentReview | None
    applied_at: int | None = Field(gt=0, le=253402300799999)


class LedgerData(BaseModel):
    objects: list[Property]
    meters: list[Meter]
    readings: list[ReadingRow]
    refills: list[Refill]
    tank_levels: list[Level]
    contract_documents: list[ContractDocument]
    documents: list[LibraryDocument]


class Archive(BaseModel):
    format: Literal["usage-counter-backup"]
    version: Literal[6]
    exportedAt: str
    data: LedgerData


class LegacyArchive(BaseModel):
    """Formats 1 to 5 are validated after converting legacy object tanks to meter tanks."""

    format: Literal["usage-counter-backup"]
    version: Literal[1, 2, 3, 4, 5]
    data: dict[str, list[dict]]


class RestoreInput(RootModel[SkipValidation[Archive | LegacyArchive]]):
    """The importer validates exact source values and reports errors by table and row ID."""


class RestoreCounts(BaseModel):
    objects: int
    meters: int
    readings: int
    refills: int
    tankLevels: int
    contractDocuments: int
    documents: int


class ReviewCounts(RestoreCounts):
    tariffs: int


class Review(BaseModel):
    incoming: ReviewCounts
    current: ReviewCounts
    version: int
    grants: int
    previewId: str


def iso_utc():
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


@contextmanager
def read_view(db):
    postgres = isinstance(db, psycopg.Connection)
    owned = db.info.transaction_status == psycopg.pq.TransactionStatus.IDLE if postgres else not db.in_transaction
    if owned:
        db.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" if postgres else "BEGIN")
    try:
        yield
    finally:
        if owned:
            db.rollback()


def export_rows(db, sql, batch=128):
    # Limit client-side buffering even when the archive exceeds the download quota.
    if isinstance(db, psycopg.Connection):
        with db.cursor(name="export_" + uuid.uuid4().hex) as cursor:
            cursor.itersize = batch
            cursor.execute(sql)
            yield from cursor
    else:
        # A legacy, read-only snapshot may be used for an upgrade preview.
        yield from db.execute(sql)


def export_backup(db, limit: int) -> bytes:
    """Use only allowlisted columns and bound serialized bytes as each row is read."""
    output = io.BytesIO()

    def append(value):
        if output.tell() + len(value) > limit:
            fail(413, "backup.tooLarge", limitMb=limit / 1024**2)
        output.write(value)

    with read_view(db):
        append(encode({"format": FORMAT, "version": VERSION, "exportedAt": iso_utc()})[:-1] + b',"data":{')
        for table, fields in COLUMNS.items():
            append(encode(table) + b":[")
            for index, row in enumerate(export_rows(db, f"SELECT {fields} FROM {table} ORDER BY id")):
                if index:
                    append(b",")
                append(encode(rules.decode_meter(row) if table == "meters" else dict(row)))
            append(b"],")
        append(b'"contract_documents":[')
        for index, (meter_id, at, pdf) in enumerate(
            export_rows(db, "SELECT meter_id, uploaded_at, pdf FROM contract_documents ORDER BY meter_id", batch=1)
        ):
            if index:
                append(b",")
            append(encode({"meter_id": meter_id, "uploaded_at": at, "pdf_base64": base64.b64encode(pdf).decode()}))
        append(b'],"documents":[')
        if isinstance(db, psycopg.Connection):
            sql = "SELECT id,meter_id,kind,filename,created_at,pdf,review,applied_at FROM documents ORDER BY id"
            for index, row in enumerate(export_rows(db, sql, batch=1)):
                if index:
                    append(b",")
                item = dict(row)
                item["pdf_base64"] = base64.b64encode(item.pop("pdf")).decode()
                append(encode(item))
        append(b"]}}")
    return output.getvalue()


def table_rows(data, table):
    rows = data.get(table)
    if not isinstance(rows, list):
        raise Problem("backup.tableMissing", table=table)
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            raise Problem("backup.rowNotObject", table=table, index=index)
    return rows


def check_ids(data, table):
    seen = set()
    for row in data[table]:
        key = row.get("id")
        if not rules.valid_id(key) or key > MAX_RESTORE_ID or key in seen:
            raise Problem("backup.id", table=table, id=key if rules.valid_id(key) else None)
        seen.add(key)


def upgrade_v1(data):
    """Move object tanks to the first oil meter, creating one only when needed."""
    oil = {}
    next_id = max((meter["id"] for meter in data["meters"]), default=0) + 1
    for meter in data["meters"]:
        key = meter.get("object_id")
        if meter.get("kind") == "oil" and rules.valid_id(key) and (key not in oil or meter["id"] < oil[key]["id"]):
            oil[key] = meter
    tank_rows = [*data["refills"], *data["tank_levels"]]
    tank_ids = {row["object_id"] for row in tank_rows if rules.valid_id(row.get("object_id"))}
    for obj in data["objects"]:
        key = obj["id"]
        size = obj.pop("tank_size", None)
        if key not in oil and (size is not None or key in tank_ids):
            if next_id > MAX_RESTORE_ID:
                raise Problem("backup.id", table="meters", id=next_id)
            oil[key] = {"id": next_id, "kind": "oil", "name": "Heizöl", "object_id": key}
            data["meters"].append(oil[key])
            next_id += 1
        if key in oil and oil[key].get("tank_size") is None:
            oil[key]["tank_size"] = size
    for row in tank_rows:
        key = row.pop("object_id", None)
        row["meter_id"] = oil.get(key, {}).get("id") if rules.valid_id(key) else None


@contextmanager
def validate_row(table, row):
    try:
        yield
    except Problem as error:
        raise Problem("backup.row", table=table, id=row["id"], cause=error.report()) from None


def lookup(index, key, label):
    if not rules.valid_id(key) or key not in index:
        raise Problem("backup.missingRef", ref=label, id=key if rules.valid_id(key) else None)
    return index[key]


def validate_documents(rows, meters):
    if not rows:
        return
    from .contracts import is_pdf

    seen = set()
    total = 0
    for row in rows:
        key = row.get("meter_id")
        at = row.get("uploaded_at")
        encoded = row.get("pdf_base64")
        if (
            not rules.valid_id(key)
            or key not in meters
            or meters[key].get("sub_of") is not None
            or key in seen
            or not isinstance(at, str)
            or len(at) != 24
            or not isinstance(encoded, str)
            or len(encoded) > 4 * ((2 * 1024**2 + 2) // 3)
        ):
            raise Problem("backup.contractDocument")
        try:
            canonical = datetime.fromisoformat(at).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            pdf = base64.b64decode(encoded, validate=True)
        except ValueError:
            raise Problem("backup.contractDocument") from None
        total += len(pdf)
        if (
            canonical != at
            or not at.endswith("Z")
            or total > 8 * 1024**2
            or not is_pdf(pdf)
            or base64.b64encode(pdf).decode() != encoded
        ):
            raise Problem("backup.contractDocument")
        seen.add(key)


def validate_library(rows, meters):
    from .contracts import is_pdf
    from .documents import valid_filename

    seen = set()
    ids = set()
    for row in rows:
        try:
            item = LibraryDocument.model_validate(row)
            pdf = base64.b64decode(item.pdf_base64, validate=True)
        except ValidationError, ValueError:
            raise Problem("backup.contractDocument") from None
        key = (item.meter_id, hashlib.sha256(pdf).hexdigest())
        if (
            item.id in ids
            or key in seen
            or item.meter_id not in meters
            or meters[item.meter_id].get("sub_of") is not None
            or not valid_filename(item.filename)
            or not is_pdf(pdf)
            or base64.b64encode(pdf).decode() != item.pdf_base64
            or (item.review is None) != (item.applied_at is None)
            or (item.review and item.review.refill and item.kind == "contract")
            or (item.review and item.review.tariff and item.kind == "refill")
        ):
            raise Problem("backup.contractDocument")
        ids.add(item.id)
        seen.add(key)


def parse_backup(body):
    """Validate all tables, relationships and amounts before issuing any destructive SQL."""
    if not isinstance(body, dict) or body.get("format") != FORMAT:
        raise Problem("backup.notBackup")
    version = body.get("version")
    if type(version) is not int or version not in range(1, VERSION + 1):
        raise Problem("backup.version", version=version if rules.valid_id(version) else None)
    if not isinstance(body.get("data"), dict):
        raise Problem("backup.noData")
    data = {table: table_rows(body["data"], table) for table in COLUMNS}
    for table in COLUMNS:
        check_ids(data, table)
    if version == 1:
        data = {name: [row.copy() for row in rows] for name, rows in data.items()}
        upgrade_v1(data)

    objects = {row["id"]: row for row in data["objects"]}
    for row in objects.values():
        with validate_row("objects", row):
            rules.validate_name(row.get("name"))
            if row.get("time_zone") is not None and not rules.valid_zone(row["time_zone"]):
                raise Problem("time.zoneInvalid")

    meters = {row["id"]: row for row in data["meters"]}
    zones = {}
    legacy_wood = set()
    for meter in meters.values():
        with validate_row("meters", meter):
            obj = lookup(objects, meter.get("object_id"), "object")
            zones[meter["id"]] = obj.get("time_zone")
            # Old exports have a placeholder litre unit on wood counters. Only migrate
            # those without stock data, never reinterpret an actual quantity as kg or rm.
            if meter.get("kind") in ("pellets", "firewood") and meter.get("tank_unit") == "l":
                if meter.get("tank_size") is not None:
                    raise Problem("tankUnit.invalid")
                legacy_wood.add(meter["id"])
                meter["tank_unit"] = rules.WOOD_UNITS[meter["kind"]]
            rules.validate_meter(meter)
            meter.setdefault("tank_size", None)
            meter.setdefault("sub_of", None)
            for field in ("gasTariff", "utilityTariff"):
                if meter.get(field) is not None:
                    rules.serialize_tariff(meter[field], meter, field)
            if meter["sub_of"] is not None:
                key = meter["sub_of"]
                parent = meters.get(key) if rules.valid_id(key) else None
                if (
                    not parent
                    or meter["kind"] != "water"
                    or parent.get("kind") != "water"
                    or parent.get("sub_of") is not None
                    or parent.get("object_id") != obj["id"]
                ):
                    raise Problem("meter.subNeedsWater")

    highest = {}
    for table, field in (("readings", "tank_level"), ("refills", "level_after"), ("tank_levels", "level")):
        for row in data[table]:
            key, level = row.get("meter_id"), row.get(field)
            if rules.valid_id(key) and rules.number(level):
                highest[key] = max(highest.get(key, 0), level)
    for key, meter in meters.items():
        if meter["tank_size"] is not None and highest.get(key, 0) > meter["tank_size"]:
            with validate_row("meters", meter):
                raise Problem("tankSize.belowLevel", level=highest[key])

    for table, validate in (
        ("readings", rules.validate_reading),
        ("refills", rules.validate_refill),
        ("tank_levels", rules.validate_level),
    ):
        for row in data[table]:
            with validate_row(table, row):
                meter = lookup(meters, row.get("meter_id"), "meter")
                if meter["id"] in legacy_wood and (table != "readings" or row.get("tank_level") is not None):
                    raise Problem("tankUnit.invalid")
                validate(row, meter)
    wood_ids = {key for key, meter in meters.items() if meter["kind"] in rules.WOOD_UNITS}
    conflict = rules.series_conflict(data, zones, wood_ids)
    if conflict:
        table, row, error = conflict
        if error.code == "backup.duplicate":
            raise error
        raise Problem("backup.row", table=table, id=row["id"], cause=error.report())
    if version >= 5 or "contract_documents" in body["data"]:
        data["contract_documents"] = table_rows(body["data"], "contract_documents")
        validate_documents(data["contract_documents"], meters)
    else:
        data["contract_documents"] = []
    data["documents"] = (
        table_rows(body["data"], "documents") if version >= 6 or "documents" in body["data"] else []
    )
    validate_library(data["documents"], meters)
    return data


def counts(data, *, review=False):
    result = {
        "objects": len(data["objects"]),
        "meters": len(data["meters"]),
        "readings": len(data["readings"]),
        "refills": len(data["refills"]),
        "tankLevels": len(data["tank_levels"]),
        "contractDocuments": len(data["contract_documents"]),
        "documents": len(data["documents"]),
    }
    if review:
        result["tariffs"] = sum(
            m.get("gasTariff") is not None or m.get("utilityTariff") is not None for m in data["meters"]
        )
    return result


def signature(request, current, digest, expires):
    db = request.state.db
    key = hmac.new(PREVIEW_KEY, encode([expires, review_principal(request), digest, generation(db)]), "sha256")
    # Omit only the changing export timestamp. The ledger has stable row and field ordering.
    key.update(memoryview(current)[current.index(b',"data":') :])
    grants = 0
    for row in db.execute("SELECT object_id,user_id,role FROM object_access ORDER BY object_id,user_id"):
        key.update(encode(list(row)))
        grants += 1
    return key.hexdigest(), grants


def replace_rows(db, cursor, data):
    for table in reversed(COLUMNS):
        db.execute(f"DELETE FROM {table}")
    cursor.executemany(
        "INSERT INTO objects (id,name,time_zone) VALUES (%s,%s,%s)",
        ((obj["id"], obj["name"].strip(), obj.get("time_zone")) for obj in data["objects"]),
    )
    for meter in sorted(data["meters"], key=lambda m: m["sub_of"] is not None):
        tariffs = [
            rules.serialize_tariff(meter[field], meter, field) if meter.get(field) is not None else None
            for field in ("gasTariff", "utilityTariff")
        ]
        db.execute(
            f"INSERT INTO meters ({METER_COLUMNS}) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            (
                meter["id"],
                meter["object_id"],
                meter["kind"],
                meter["name"].strip(),
                meter["sub_of"],
                (meter.get("serial") or "").strip() or None,
                meter["tank_size"],
                meter.get("tank_unit") or rules.WOOD_UNITS.get(meter["kind"], "l"),
                meter.get("tank_density"),
                *tariffs,
            ),
        )
    for table in ("readings", "refills", "tank_levels"):
        columns = COLUMNS[table].split(", ")
        placeholders = ",".join("%s" for _ in columns)
        cursor.executemany(
            f"INSERT INTO {table} ({COLUMNS[table]}) VALUES ({placeholders})",
            (tuple(row.get(field, "" if field == "note" else None) for field in columns) for row in data[table]),
        )
    cursor.executemany(
        "INSERT INTO contract_documents (meter_id,uploaded_at,pdf) VALUES (%s,%s,%s)",
        (
            (row["meter_id"], row["uploaded_at"], base64.b64decode(row["pdf_base64"], validate=True))
            for row in data["contract_documents"]
        ),
    )

    # Restore history as data only. Never replay a delivery or redirect a document to a provider.
    for item in data["documents"]:
        pdf = base64.b64decode(item["pdf_base64"], validate=True)
        cursor.execute(
            """INSERT INTO documents(id,meter_id,kind,filename,created_at,pdf,digest,review,applied_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (
                item["id"],
                item["meter_id"],
                item["kind"],
                item["filename"],
                item["created_at"],
                pdf,
                hashlib.sha256(pdf).hexdigest(),
                Jsonb(item["review"]) if item["review"] else None,
                item["applied_at"],
            ),
        )


def restore_action(request, body, digest, preview_id=None, *, replace=False):
    require_admin(request)
    lock = request.app.state.recovery_lock
    if not lock.acquire(blocking=False):
        fail(429, "restore.busy")
    db = request.state.db
    try:
        data = parse_backup(body)
        with transaction(db):
            require_admin(request)
            snapshot = export_backup(db, request.app.state.config.backup_limit)
            if not replace:
                expires = now_ms() + PREVIEW_LIFETIME
                key, grants = signature(request, snapshot, digest, expires)
                return {
                    "incoming": counts(data, review=True),
                    "current": counts(json.loads(snapshot)["data"], review=True),
                    "version": body["version"],
                    "grants": grants,
                    "previewId": f"{expires}.{key}",
                }
            match = re.fullmatch(r"([0-9]{13})\.([a-f0-9]{64})", preview_id or "")
            if not match or int(match[1]) <= now_ms():
                fail(409, "backup.previewChanged")
            key, _ = signature(request, snapshot, digest, int(match[1]))
            if not hmac.compare_digest(key, match[2]):
                fail(409, "backup.previewChanged")
            try:
                parse_backup(json.loads(snapshot))
            except Problem as error:
                raise Problem("backup.recoveryInvalid", cause=error.report()) from None
            reauthorize(request)
            require_admin(request)
            audit_grant_removals(request)
            audit(request, "restore_backup")
            with db.cursor() as cursor:
                replace_rows(db, cursor, data)
            db.execute("SET CONSTRAINTS ALL IMMEDIATE")
            reset_sequences(db, ledger_only=True)
            db.execute(
                "UPDATE backup_state SET recovery=%s, recovered_at=%s WHERE id=1",
                (snapshot.decode(), iso_utc()),
            )
            rotate_generation(db)
            return counts(data)
    except psycopg.Error:
        raise Problem("backup.failed") from None
    finally:
        lock.release()


def download(body, date, label):
    return Response(
        body,
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="usage-counter-{label}-{date[:10]}.json"',
            "Cache-Control": "private, no-store",
        },
    )


@router.get("/backup", response_model=Archive)
def export_ledger(request: Request):
    """Download a plaintext JSON ledger with all properties, tariffs and contract documents."""
    require_admin(request)
    return download(export_backup(request.state.db, request.app.state.config.backup_limit), iso_utc(), "backup")


@router.get("/backup/recovery", response_model=Archive)
def export_recovery(request: Request):
    """Download the ledger that immediately preceded the last successful replacement."""
    require_admin(request)
    body, at = request.state.db.execute("SELECT recovery,recovered_at FROM backup_state WHERE id=1").fetchone()
    if body is None:
        fail(404, "backup.recoveryMissing")
    return download(body, at, "recovery")


@router.post("/restore/preview", response_model=Review)
async def preview(request: Request, body: RestoreInput):
    """Validate an archive and review counts and grant removals. The previewId expires after 15 minutes."""
    require_admin(request)
    digest = hashlib.sha256(await request.body()).hexdigest()
    return await run_in_threadpool(restore_action, request, body.root, digest)


@router.post("/restore", response_model=RestoreCounts)
async def restore(
    request: Request,
    body: RestoreInput,
    confirm: Annotated[
        str | None, Query(description="Use replace to confirm replacement of the entire ledger.")
    ] = None,
    preview_id: Annotated[
        str | None, Header(alias="X-Restore-Preview", description="previewId from POST /api/restore/preview.")
    ] = None,
):
    """Send identical JSON bytes with confirm=replace and X-Restore-Preview. Changes to records, grants,
    generation, principal or the file require another preview. Accounts remain and property grants are cleared.
    """
    require_admin(request)
    if confirm != "replace":
        raise Problem("restore.unconfirmed")
    digest = hashlib.sha256(await request.body()).hexdigest()
    return await run_in_threadpool(restore_action, request, body.root, digest, preview_id, replace=True)
