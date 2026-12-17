"""Property, meter and observation endpoints. All changes validate under a write reservation."""

import re
from typing import Annotated, Literal

from fastapi import APIRouter, Header, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from . import rules
from .core import audit, fail, now_ms, require_access, require_admin, transaction, visible_objects
from .rules import ID, GasTariff, Kind, Problem, UtilityTariff

router = APIRouter(prefix="/api", tags=["Ledger"])
BrowserZone = Annotated[
    str | None,
    Header(alias="Time-Zone", description="Browser IANA time zone for properties without a configured zone."),
]
METER_COLUMNS = (
    "id, object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density, gas_tariff, utility_tariff"
)
READING_COLUMNS = "id, meter_id, read_at, meter, tank_level, note"
REFILL_COLUMNS = "id, meter_id, filled_at, meter, liters, total_eur, currency, level_after, note"
LEVEL_COLUMNS = "id, meter_id, read_at, level, note"
OPERATION_ID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}")
Timestamp = Annotated[
    str,
    Field(
        description="Local minute at the property or UTC ending in Z. Use UTC for repeated local minutes.",
        examples=["2025-03-01T10:00", "2025-10-26T01:30Z"],
        json_schema_extra={"pattern": "^" + rules.DATE_TIME.pattern + "$"},
    ),
]
Amount = Annotated[float, Field(json_schema_extra={"minimum": 0})]
Name = Annotated[str, Field(json_schema_extra={"minLength": 1, "maxLength": 100})]
Note = Annotated[str, Field(json_schema_extra={"maxLength": 200})]


class Input(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)


class PropertyEdit(Input):
    name: Name | None = None
    time_zone: str | None = Field(None, description="IANA time zone. Fixed once set.", examples=["Europe/Berlin"])


class PropertyCreate(PropertyEdit):
    name: Name


class Property(PropertyCreate):
    id: ID
    role: Literal["viewer", "recorder", "manager"] | None = None


class MeterEdit(Input):
    name: Name | None = None
    serial: str | None = None
    tank_size: float | None = Field(
        None, description="Storage capacity up to 100000. Optional for oil and wood. For gas, set only for LPG."
    )
    tank_unit: str | None = Field(
        None,
        description="Stock unit. Fixed kg for pellets and rm (stacked cubic metres) for firewood. "
        "Otherwise l, or kg for LPG. Omit on creation to use the default for this kind.",
    )
    tank_density: float | None = Field(None, description="Gas density in kg/l, from 0.3 to 1.")


class MeterCreate(MeterEdit):
    name: Name
    kind: Kind = Field(
        description="Use separate cumulative kWh registers for grid import (power), heat pump electricity "
        "(heatpump), heat delivered by the pump (heat_output), photovoltaic generation (pv), "
        "grid export (feedin) and solar heat (solarthermal). Record related meters at the same instant."
    )
    sub_of: ID | None = Field(None, description="ID of a main water meter on the same property.")


class Meter(MeterCreate):
    id: ID
    object_id: ID
    tank_unit: Literal["l", "kg", "rm"]
    gasTariff: GasTariff | None
    utilityTariff: UtilityTariff | None


class TariffChange(Input):
    ocrRevision: str | None = Field(
        None, description="Pass the revision of the reviewed OCR result if accepting a proposal."
    )

    @model_validator(mode="wrap")
    @classmethod
    def validate_change(cls, data, handler):
        try:
            return handler(data)
        except ValidationError:
            key = "gasTariff" if cls is GasTariffChange else "utilityTariff"
            raise Problem(key + ".invalid") from None


class GasTariffChange(TariffChange):
    tariff: GasTariff | None


class UtilityTariffChange(TariffChange):
    tariff: UtilityTariff | None


class ReadingCreate(Input):
    meter_id: ID
    read_at: Timestamp
    meter: Amount = Field(description="Cumulative counter reading in the meter's native unit.")
    tank_level: Amount | None = Field(None, description="Observed stock in the meter's tank_unit.")
    note: Note = ""


class ReadingRow(ReadingCreate):
    id: ID


class Reading(ReadingRow):
    kind: Kind


class ReadingCorrection(Input):
    meter: Amount | None = None
    note: Note | None = None
    expectedMeter: Amount | None = None
    expectedNote: Note | None = None


class LevelCreate(Input):
    read_at: Timestamp
    level: Amount = Field(description="Observed stock in the meter's tank_unit, including same-minute deliveries.")
    note: Note = ""


class Level(LevelCreate):
    id: ID
    meter_id: ID


class Delivery(Input):
    filled_at: Timestamp
    meter: Amount | None = None
    liters: float = Field(
        description="Delivered amount in tank_unit (l, kg or rm). The field name is kept for compatibility.",
        json_schema_extra={"exclusiveMinimum": 0, "maximum": rules.MAX_VALUE},
    )
    total_eur: Amount | None = Field(None, description="Total paid in the selected currency.")
    currency: Annotated[str, Field(json_schema_extra={"enum": list(rules.CURRENCIES)})] | None = None
    level_after: Amount | None = Field(
        None,
        description="Stock after delivery. For wood, omit to add to prior stock. For oil or LPG, "
        "omitting it indicates a full tank if capacity is known.",
    )
    note: Note = ""


class RefillCreate(Delivery):
    operationId: str | None = None


class Refill(Delivery):
    id: ID
    meter_id: ID


def audit_grant_removals(request, object_id=None):
    if request.state.user is None:
        return
    for grant in request.state.db.execute(
        "SELECT * FROM object_access WHERE (%s::bigint IS NULL OR object_id=%s)", (object_id, object_id)
    ):
        audit(
            request,
            "remove_object_access",
            object_id=grant["object_id"],
            subject_id=grant["user_id"],
            old_role=grant["role"],
        )


def get_property(db, object_id):
    row = db.execute("SELECT id, name, time_zone FROM objects WHERE id=%s", (object_id,)).fetchone()
    if not row:
        fail(404, "object.notFound")
    return dict(row)


def get_meter(db, meter_id, *, stock=False):
    row = db.execute(f"SELECT {METER_COLUMNS} FROM meters WHERE id=%s", (meter_id,)).fetchone()
    if not row:
        fail(404, "meter.notFound" if stock else "not_found")
    if stock and not rules.supports_stock(row):
        raise Problem("meter.noTank")
    return dict(row)


def list_entries(db, object_id, table):
    cols = {"readings": READING_COLUMNS, "refills": REFILL_COLUMNS, "tank_levels": LEVEL_COLUMNS}[table]
    projection = ", ".join("r." + field for field in cols.split(", "))
    if table == "readings":
        projection += ", m.kind"
    field = "filled_at" if table == "refills" else "read_at"
    return [
        dict(row)
        for row in db.execute(
            f"""
        SELECT {projection} FROM {table} r JOIN meters m ON m.id=r.meter_id
        JOIN objects o ON o.id=m.object_id WHERE o.id=%s
        ORDER BY chronology_key(r.{field}, o.time_zone), r.id
    """,
            (object_id,),
        )
    ]


def check_zone(db, zone, current=None):
    if zone is None or current and current["time_zone"] == zone:
        return
    if not rules.valid_zone(zone):
        raise Problem("time.zoneInvalid")
    if current is None:
        return
    if current["time_zone"] is not None:
        raise Problem("time.zoneLocked")
    object_id = current["id"]
    entries = {name: list_entries(db, object_id, name) for name in ("readings", "refills", "tank_levels")}
    zones = {row["meter_id"]: zone for rows in entries.values() for row in rows}
    wood_ids = {
        r["id"]
        for r in db.execute("SELECT id,kind FROM meters WHERE object_id=%s", (object_id,))
        if r["kind"] in rules.WOOD_UNITS
    }
    conflict = rules.series_conflict(entries, zones, wood_ids)
    if conflict:
        _, row, _ = conflict
        name = get_meter(db, row["meter_id"])["name"]
        raise Problem("time.zoneConflict", meter=name, timestamp=row.get("read_at") or row["filled_at"])


@router.get("/objects", response_model=list[Property], response_model_exclude_unset=True)
def properties(request: Request):
    rows = request.state.db.execute("SELECT id,name,time_zone FROM objects ORDER BY id")
    return visible_objects(request, [dict(row) for row in rows])


@router.post("/objects", response_model=Property, response_model_exclude_unset=True, status_code=201)
def create_property(request: Request, body: PropertyCreate):
    db = request.state.db
    with transaction(db):
        require_admin(request)
        rules.validate_name(body.name)
        check_zone(db, body.time_zone)
        row = db.execute(
            "INSERT INTO objects (name,time_zone) VALUES (%s,%s) RETURNING id", (body.name.strip(), body.time_zone)
        )
        return get_property(db, row.fetchone()[0])


@router.put("/objects/{id}", response_model=Property, response_model_exclude_unset=True)
def edit_property(request: Request, id: ID, body: PropertyEdit):
    db = request.state.db
    with transaction(db):
        require_access(request, "object", id, "manager")
        current = get_property(db, id)
        name = current["name"] if body.name is None else body.name
        zone = current["time_zone"] if body.time_zone is None else body.time_zone
        rules.validate_name(name)
        check_zone(db, zone, current)
        db.execute("UPDATE objects SET name=%s,time_zone=%s WHERE id=%s", (name.strip(), zone, id))
        return get_property(db, id)


@router.delete("/objects/{id}", status_code=204)
def delete_property(request: Request, id: ID):
    db = request.state.db
    with transaction(db):
        require_admin(request)
        require_access(request, "object", id, "manager")
        get_property(db, id)
        audit_grant_removals(request, id)
        db.execute("UPDATE api_tokens SET revoked_at=%s WHERE object_id=%s AND revoked_at IS NULL", (now_ms(), id))
        db.execute("DELETE FROM objects WHERE id=%s", (id,))
        audit(request, "delete_object", object_id=id)


@router.get("/objects/{id}/meters", response_model=list[Meter])
def meters(request: Request, id: ID):
    require_access(request, "object", id, "viewer")
    db = request.state.db
    get_property(db, id)
    rows = db.execute(f"SELECT {METER_COLUMNS} FROM meters WHERE object_id=%s ORDER BY id", (id,))
    return [rules.decode_meter(row) for row in rows]


@router.post("/objects/{id}/meters", response_model=Meter, status_code=201)
def create_meter(request: Request, id: ID, body: MeterCreate):
    db = request.state.db
    with transaction(db):
        require_access(request, "object", id, "manager")
        get_property(db, id)
        rules.validate_meter(body.model_dump())
        if body.sub_of is not None:
            parent = db.execute("SELECT * FROM meters WHERE id=%s AND object_id=%s", (body.sub_of, id)).fetchone()
            if not parent or parent["kind"] != "water" or parent["sub_of"] is not None:
                raise Problem("meter.subNeedsWater")
            if body.kind != "water":
                raise Problem("meter.subOnlyWater")
        row = db.execute(
            """
            INSERT INTO meters (object_id, kind, name, sub_of, serial, tank_size, tank_unit, tank_density)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s) RETURNING id
        """,
            (
                id,
                body.kind,
                body.name.strip(),
                body.sub_of,
                (body.serial or "").strip() or None,
                body.tank_size,
                body.tank_unit or rules.WOOD_UNITS.get(body.kind, "l"),
                body.tank_density,
            ),
        )
        return rules.decode_meter(get_meter(db, row.fetchone()[0]))


@router.put("/meters/{id}", response_model=Meter)
def edit_meter(request: Request, id: ID, body: MeterEdit):
    db = request.state.db
    with transaction(db):
        require_access(request, "meter", id, "manager")
        old = get_meter(db, id)
        meter = old | body.model_dump(exclude_unset=True)
        if body.name is None:
            meter["name"] = old["name"]
        if meter["tank_unit"] is None:
            raise Problem("tankUnit.invalid")
        rules.validate_meter(meter)
        size = meter["tank_size"]
        if size is not None and old["gas_tariff"] is not None:
            raise Problem("gasTariff.removeBeforeTank")
        wood = meter["kind"] in rules.WOOD_UNITS
        entries, highest = db.execute(
            """
            SELECT count(*), max(level) FROM (
                SELECT coalesce(level_after, CASE WHEN %s THEN liters END) AS level FROM refills WHERE meter_id=%s
                UNION ALL SELECT tank_level FROM readings WHERE meter_id=%s AND tank_level IS NOT NULL
                UNION ALL SELECT level FROM tank_levels WHERE meter_id=%s
            ) AS measurements
        """,
            (wood, id, id, id),
        ).fetchone()
        if entries and size is None and old["tank_size"] is not None and not wood:
            raise Problem("tank.hasEntries")
        if entries and meter["tank_unit"] != old["tank_unit"]:
            raise Problem("tankUnit.locked")
        if size is not None and highest is not None and size < highest:
            raise Problem("tankSize.belowLevel", level=highest)
        db.execute(
            "UPDATE meters SET name=%s,serial=%s,tank_size=%s,tank_unit=%s,tank_density=%s WHERE id=%s",
            (
                meter["name"].strip(),
                (meter["serial"] or "").strip() or None,
                size,
                meter["tank_unit"],
                meter["tank_density"],
                id,
            ),
        )
        return rules.decode_meter(get_meter(db, id))


def change_tariff(request, meter_id, body, field):
    with transaction(request.state.db):
        return update_tariff(request, meter_id, body, field)


def update_tariff(request, meter_id, body, field):
    """Update within the caller's write transaction, including document review."""
    db = request.state.db
    require_access(request, "meter", meter_id, "manager")
    meter = get_meter(db, meter_id)
    value = rules.serialize_tariff(body.tariff, meter, field)
    if "ocrRevision" in body.model_fields_set:
        from .contracts import accepts_ocr_revision

        if not accepts_ocr_revision(db, meter_id, body.ocrRevision):
            fail(409, "ocr.stale")
    column = "gas_tariff" if field == "gasTariff" else "utility_tariff"
    db.execute(f"UPDATE meters SET {column}=%s WHERE id=%s", (value, meter_id))
    return rules.decode_meter(get_meter(db, meter_id))


@router.put("/meters/{id}/gas-tariff", response_model=Meter)
def change_gas_tariff(request: Request, id: ID, body: GasTariffChange):
    """Set a natural gas tariff, or pass a null tariff to remove it."""
    return change_tariff(request, id, body, "gasTariff")


@router.put("/meters/{id}/utility-tariff", response_model=Meter)
def change_utility_tariff(request: Request, id: ID, body: UtilityTariffChange):
    """Set a utility tariff or pass null to clear it. Only water meters accept wastewater charges.

    Use a nonnegative price for export credits (feedin) or reference values for generated electricity
    and heat. Count heat pump electricity only once when calculating grid costs.
    """
    return change_tariff(request, id, body, "utilityTariff")


def delete_entry(request, source, table, row_id, action):
    db = request.state.db
    with transaction(db):
        require_access(request, source, row_id, "manager")
        if not db.execute(f"DELETE FROM {table} WHERE id=%s", (row_id,)).rowcount:
            fail(404, "not_found")
        audit(request, action, subject_id=row_id)


@router.delete("/meters/{id}", status_code=204)
def delete_meter(request: Request, id: ID):
    delete_entry(request, "meter", "meters", id, "delete_meter")


def history(request, object_id, table):
    require_access(request, "object", object_id, "viewer")
    get_property(request.state.db, object_id)
    return list_entries(request.state.db, object_id, table)


@router.get("/objects/{id}/readings", response_model=list[Reading])
def readings(request: Request, id: ID):
    return history(request, id, "readings")


def get_reading(db, reading_id):
    row = db.execute(
        """
        SELECT r.id,r.meter_id,m.kind,r.read_at,r.meter,r.tank_level,r.note
        FROM readings r JOIN meters m ON m.id=r.meter_id WHERE r.id=%s
    """,
        (reading_id,),
    ).fetchone()
    if not row:
        fail(404, "not_found")
    return dict(row)


def reject_duplicate(db, table, meter_id, stamp, zone, code):
    if db.execute(
        f"SELECT 1 FROM {table} WHERE meter_id=%s AND chronology_key(read_at,%s)=%s",
        (meter_id, zone, rules.chronology_key(stamp, zone)),
    ).fetchone():
        fail(409, code)


@router.post("/readings", response_model=Reading | list[Reading], status_code=201)
def record_readings(request: Request, body: ReadingCreate | list[ReadingCreate], time_zone: BrowserZone = None):
    """Record one observation or an atomic batch with at most one observation per meter."""
    db = request.state.db
    batch = isinstance(body, list)
    items = body if batch else [body]
    wall_now = rules.reading_wall_now(time_zone)
    result = []
    with transaction(db):
        for item in items:
            require_access(request, "meter", item.meter_id, "recorder")
        if not items or len({item.meter_id for item in items}) != len(items):
            raise Problem("readings.onePerMeter")
        for index, item in enumerate(items, start=1):
            try:
                meter = db.execute("SELECT * FROM meters WHERE id=%s", (item.meter_id,)).fetchone()
                if not meter:
                    raise Problem("meter.unknown")
                zone = get_property(db, meter["object_id"])["time_zone"]
                stamp = rules.observation_input(item.read_at, zone)
                rules.validate_reading(item.model_dump() | {"read_at": stamp}, meter, wall_now)
                rules.check_counter(db, meter, zone, stamp, item.meter)
            except Problem as error:
                if not batch:
                    raise
                raise Problem("reading.entry", index=index, cause=error.report()) from None
            reject_duplicate(db, "readings", item.meter_id, stamp, zone, "reading.duplicate")
            row = db.execute(
                "INSERT INTO readings (meter_id,read_at,meter,tank_level,note) VALUES (%s,%s,%s,%s,%s) RETURNING id",
                (item.meter_id, stamp, item.meter, item.tank_level, item.note.strip()),
            )
            result.append(get_reading(db, row.fetchone()[0]))
    return result if batch else result[0]


@router.put("/readings/{id}", response_model=Reading)
def correct_reading(request: Request, id: ID, body: ReadingCorrection):
    """Correct a reading or its note. Expected values prevent overwriting intervening edits."""
    db = request.state.db
    with transaction(db):
        require_access(request, "reading", id, "recorder")
        old = get_reading(db, id)
        meter = get_meter(db, old["meter_id"])
        update = body.model_dump(exclude_unset=True)
        for key, field in (("expectedMeter", "meter"), ("expectedNote", "note")):
            if key in update and update[key] != old[field]:
                fail(409, "reading.changed")
        row = old | update
        rules.validate_reading(row, meter)
        if "meter" in update:
            zone = get_property(db, meter["object_id"])["time_zone"]
            rules.check_counter(db, meter, zone, row["read_at"], row["meter"])
        note = row["note"].strip()
        db.execute("UPDATE readings SET meter=%s,note=%s WHERE id=%s", (row["meter"], note, id))
        db.execute(
            """
            INSERT INTO reading_corrections
            (reading_id,object_id,changed_at,user_id,old_value,new_value,old_note,new_note)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s)
        """,
            (
                id,
                meter["object_id"],
                now_ms(),
                (request.state.user or {}).get("id"),
                old["meter"],
                row["meter"],
                old["note"],
                note,
            ),
        )
        return get_reading(db, id)


@router.delete("/readings/{id}", status_code=204)
def delete_reading(request: Request, id: ID):
    delete_entry(request, "reading", "readings", id, "delete_reading")


@router.get("/objects/{id}/tank-levels", response_model=list[Level])
def tank_levels(request: Request, id: ID):
    return history(request, id, "tank_levels")


@router.post("/meters/{id}/tank-levels", response_model=Level, status_code=201)
def add_tank_level(request: Request, id: ID, body: LevelCreate, time_zone: BrowserZone = None):
    db = request.state.db
    with transaction(db):
        require_access(request, "meter", id, "recorder")
        meter = get_meter(db, id, stock=True)
        zone = get_property(db, meter["object_id"])["time_zone"]
        stamp = rules.observation_input(body.read_at, zone)
        rules.validate_level(body.model_dump() | {"read_at": stamp}, meter, rules.reading_wall_now(time_zone))
        reject_duplicate(db, "tank_levels", id, stamp, zone, "tankLevel.duplicate")
        row = db.execute(
            "INSERT INTO tank_levels (meter_id,read_at,level,note) VALUES (%s,%s,%s,%s) RETURNING id",
            (id, stamp, body.level, body.note.strip()),
        )
        return dict(
            db.execute(f"SELECT {LEVEL_COLUMNS} FROM tank_levels WHERE id=%s", (row.fetchone()[0],)).fetchone()
        )


@router.delete("/tank-levels/{id}", status_code=204)
def delete_tank_level(request: Request, id: ID):
    delete_entry(request, "tankLevel", "tank_levels", id, "delete_tank_level")


@router.get("/objects/{id}/refills", response_model=list[Refill])
def refills(request: Request, id: ID):
    return history(request, id, "refills")


@router.post(
    "/meters/{id}/refills",
    response_model=Refill,
    status_code=201,
    responses={200: {"model": Refill, "description": "Existing delivery for the same operationId"}},
)
def add_refill(request: Request, response: Response, id: ID, body: RefillCreate, time_zone: BrowserZone = None):
    """Use one lowercase UUID v4 as operationId per delivery. Reuse it only for identical retries."""
    with transaction(request.state.db):
        return record_refill(request, id, body, time_zone, response)


def record_refill(request, id, body, time_zone, response=None, *, from_document=False):
    """Validate and record a delivery under the caller's write reservation."""
    db = request.state.db
    require_access(request, "meter", id, "recorder")
    meter = get_meter(db, id, stock=True)
    zone = get_property(db, meter["object_id"])["time_zone"]
    stamp = rules.observation_input(body.filled_at, zone)
    fields = body.model_dump(exclude={"operationId"}) | {"meter_id": id, "filled_at": stamp}
    rules.validate_refill(fields, meter, rules.reading_wall_now(time_zone))
    fields["note"] = fields["note"].strip()
    actor = (request.state.user or {}).get("id", 0)
    if "operationId" in body.model_fields_set:
        if not OPERATION_ID.fullmatch(body.operationId or ""):
            raise Problem("request.invalid")
        prior = db.execute(
            """
            SELECT f.* FROM refills f JOIN refill_operations r ON r.refill_id=f.id
            WHERE r.actor_id=%s AND r.operation_id=%s
        """,
            (actor, body.operationId),
        ).fetchone()
        if prior:
            if any(prior[k] != value for k, value in fields.items()):
                fail(409, "refill.operationChanged")
            if response is not None:
                response.status_code = 200
            return dict(prior)
    if (
        from_document
        and db.execute(
            """SELECT 1 FROM refills WHERE meter_id=%s AND liters=%s
           AND chronology_key(filled_at,%s)=chronology_key(%s,%s) LIMIT 1""",
            (id, body.liters, zone, stamp, zone),
        ).fetchone()
    ):
        fail(409, "document.deliveryExists")
    # Check new deliveries only. Existing archives can predate a tank replacement.
    if meter["tank_size"] is not None and body.liters > meter["tank_size"]:
        raise Problem("refill.amount", max=meter["tank_size"])
    if body.level_after is not None and body.level_after < body.liters:
        raise Problem("refill.belowDelivery")
    if body.meter is not None:
        rules.check_counter(db, meter, zone, stamp, body.meter, delivery=True)
    row = db.execute(
        """
        INSERT INTO refills (meter_id,filled_at,meter,liters,total_eur,currency,level_after,note)
        VALUES (%(meter_id)s,%(filled_at)s,%(meter)s,%(liters)s,%(total_eur)s,%(currency)s,%(level_after)s,%(note)s) RETURNING id
    """,
        fields,
    ).fetchone()
    if body.operationId:
        db.execute(
            "INSERT INTO refill_operations (actor_id,operation_id,refill_id) VALUES (%s,%s,%s)",
            (actor, body.operationId, row[0]),
        )
    return {"id": row[0], **fields}


@router.delete("/refills/{id}", status_code=204)
def delete_refill(request: Request, id: ID):
    delete_entry(request, "refill", "refills", id, "delete_refill")
