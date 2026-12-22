"""Preview CSV rows locally parsed by the browser and merge only an unchanged review."""

import csv
import hmac
import io
import json
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, SkipValidation

from . import rules
from .auth import review_principal
from .core import audit, fail, generation, require_access, transaction
from .ledger import BrowserZone, ReadingCreate, get_property
from .rules import ID, Problem

router = APIRouter(prefix="/api/objects/{id}/readings", tags=["Reading CSV"])
MAX_ROWS = 500
EXPORT_LIMIT = 10 * 1024**2
FORMULA = re.compile(r"^[\s\ufeff]*['=+@＝＋－＠-]")


class CsvRequest(BaseModel):
    # Validate each row ourselves: a preview returns all row errors together.
    rows: SkipValidation[Annotated[list[ReadingCreate], Field(min_length=1, max_length=MAX_ROWS)]]


class CsvMerge(CsvRequest):
    confirm: Literal["merge"]
    previewId: str


class CsvProblem(BaseModel):
    code: str
    params: dict | None = None


class CsvRow(BaseModel):
    row: int
    status: Literal["conflict", "new", "unchanged"]
    error: CsvProblem | None = None


class CsvPreview(BaseModel):
    added: int
    unchanged: int
    conflicts: int
    rows: list[CsvRow]
    previewId: str


def classify(db, prop, items, wall_now, actor, review_key):
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_ROWS:
        raise Problem("csv.rows", max=MAX_ROWS)
    # Fetch only meters of the selected property, so foreign IDs remain indistinguishable from missing ones.
    meters = {row["id"]: row for row in db.execute("SELECT * FROM meters WHERE object_id=%s", (prop["id"],))}
    zone = prop["time_zone"]
    seen = set()
    statuses = []
    candidates = []
    for index, item in enumerate(items, start=1):
        try:
            meter_id = item.get("meter_id") if isinstance(item, dict) else None
            if not rules.valid_id(meter_id) or meter_id not in meters:
                raise Problem("meter.unknown")
            meter = meters[meter_id]
            rules.validate_reading(item, meter, wall_now)
            if item.get("tank_level") is not None:
                raise Problem("csv.columns")
            instant = rules.chronology_key(item["read_at"], zone)
            key = meter_id, instant
            if key in seen:
                raise Problem("reading.duplicate")
            seen.add(key)
            note = item.get("note", "").strip()
            old = db.execute(
                "SELECT meter,note FROM readings WHERE meter_id=%s AND chronology_key(read_at,%s)=%s",
                (meter_id, zone, instant),
            ).fetchone()
            if old:
                if item["meter"] != old["meter"] or note != old["note"]:
                    raise Problem("reading.duplicate")
                statuses.append({"row": index, "status": "unchanged"})
                continue
            stamp = rules.observation_input(item["read_at"], zone)
            rules.check_counter(db, meter, zone, stamp, item["meter"])
            candidates.append((meter_id, instant, index, stamp, item["meter"], note))
            statuses.append({"row": index, "status": "new"})
        except Problem as error:
            statuses.append({"row": index, "status": "conflict", "error": error.report()})
    candidates.sort()
    highest = {}
    for current in candidates:
        meter_id, _, row_index, _, value, _ = current
        previous = highest.get(meter_id)
        if previous is not None and value < previous:
            error = Problem("reading.belowPrevious", previous=previous)
            statuses[row_index - 1].update(status="conflict", error=error.report())
        else:
            highest[meter_id] = value
    result = {
        "added": sum(row["status"] == "new" for row in statuses),
        "unchanged": sum(row["status"] == "unchanged" for row in statuses),
        "conflicts": sum(row["status"] == "conflict" for row in statuses),
        "rows": statuses,
    }
    # Bind the interpretation of local timestamps as well as the submitted values.
    review = ["csv", actor, prop["id"], zone, generation(db), items, result]
    result["previewId"] = hmac.digest(review_key, json.dumps(review, sort_keys=True).encode(), "sha256").hex()
    return result, candidates


def csv_action(request, object_id, body, time_zone, merge):
    db = request.state.db
    with transaction(db):
        require_access(request, "object", object_id, "recorder")
        prop = get_property(db, object_id)
        now = rules.reading_wall_now(prop["time_zone"] or time_zone)
        result, rows = classify(db, prop, body.rows, now, review_principal(request), request.app.state.review_key)
        if merge:
            if not re.fullmatch(r"[a-f0-9]{64}", body.previewId):
                raise Problem("csv.previewRequired")
            if result["conflicts"]:
                fail(409, "csv.conflicts")
            if not hmac.compare_digest(body.previewId, result["previewId"]):
                fail(409, "csv.previewChanged")
            if rows:
                with db.cursor() as cursor:
                    cursor.executemany(
                        "INSERT INTO readings (meter_id,read_at,meter,note) VALUES (%s,%s,%s,%s)",
                        ((meter_id, stamp, value, note) for meter_id, _, _, stamp, value, note in rows),
                    )
                audit(request, "import_readings", object_id=object_id)
    return result


@router.post("/import/preview", response_model=CsvPreview, response_model_exclude_none=True)
def preview_csv(request: Request, id: ID, body: CsvRequest, time_zone: BrowserZone = None):
    """Classify up to 500 CSV records. Keep the previewId for the merge request."""
    return csv_action(request, id, body, time_zone, False)


@router.post("/import", response_model=CsvPreview, response_model_exclude_none=True)
def merge_csv(request: Request, id: ID, body: CsvMerge, time_zone: BrowserZone = None):
    """Repeat the previewed rows with confirm=merge and their previewId. A conflict cancels the entire import."""
    return csv_action(request, id, body, time_zone, True)


@router.get(
    ".csv", response_class=Response, responses={200: {"content": {"text/csv": {"schema": {"type": "string"}}}}}
)
def export_csv(request: Request, id: ID):
    """Export chronological readings per meter with spreadsheet formula escaping."""
    require_access(request, "object", id, "viewer")
    db = request.state.db
    get_property(db, id)
    rows = db.execute(
        """
        SELECT r.meter_id,r.read_at,r.meter,r.note FROM readings r
        JOIN meters m ON m.id=r.meter_id JOIN objects o ON o.id=m.object_id
        WHERE o.id=%s ORDER BY r.meter_id, chronology_key(r.read_at, o.time_zone), r.id
    """,
        (id,),
    )
    output = bytearray(b"meter_id,read_at,meter,note\r\n")
    line = io.StringIO(newline="")
    writer = csv.writer(line, quoting=csv.QUOTE_ALL)
    for meter_id, stamp, value, note in rows:
        line.seek(0)
        line.truncate()
        if FORMULA.match(note):
            note = "'" + note
        writer.writerow((meter_id, stamp, int(value) if float(value).is_integer() else value, note))
        output.extend(line.getvalue().encode("utf-8"))
        if len(output) > EXPORT_LIMIT:
            fail(413, "csv.exportTooLarge")
    return Response(
        bytes(output),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="usage-counter-object-{id}.csv"'},
    )
