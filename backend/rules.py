"""Shared ledger validation and time ordering for writes, imports and recovery."""

import json
import math
import re
from collections import defaultdict
from datetime import UTC, date, datetime
from functools import lru_cache
from itertools import groupby
from typing import Annotated, Literal, get_args
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

MAX_VALUE = 100_000
MAX_ID = 2**53 - 1
KwhKind = Literal["power", "heatpump", "heat_output", "pv", "feedin", "solarthermal"]
KWH_KINDS = get_args(KwhKind)
Kind = Literal["oil", "gas", "water", KwhKind, "pellets", "firewood"]
METER_KINDS = get_args(Kind)
WOOD_UNITS = {"pellets": "kg", "firewood": "rm"}
CURRENCIES = ("EUR", "USD", "GBP", "CHF", "SEK", "PLN")
DATE_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}Z?")
ZONE = re.compile(r"[A-Za-z][A-Za-z0-9_+/-]{0,99}")
EPOCH = datetime(1970, 1, 1)
ID = Annotated[int, Field(gt=0, le=MAX_ID)]
Price = Annotated[float, Field(ge=0, le=MAX_VALUE)]
Minute = Annotated[str, Field(pattern="^" + DATE_TIME.pattern + "$")]


def valid_id(value):
    return type(value) is int and 0 < value <= MAX_ID


def number(value):
    if type(value) is int:
        return -MAX_ID <= value <= MAX_ID
    return type(value) is float and math.isfinite(value)


def is_tank(meter):
    return meter["kind"] == "oil" or meter["kind"] == "gas" and meter["tank_size"] is not None


def supports_stock(meter):
    return meter["kind"] in WOOD_UNITS or is_tank(meter)


def supports_utility(meter):
    return meter["kind"] in (*KWH_KINDS, "water", *WOOD_UNITS) and meter["sub_of"] is None


def valid_zone(zone):
    if not isinstance(zone, str) or not ZONE.fullmatch(zone):
        return False
    try:
        ZoneInfo(zone)
    except ValueError, ZoneInfoNotFoundError:
        return False
    return True


def parse_minute(value):
    if not isinstance(value, str) or not DATE_TIME.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value.removesuffix("Z"))
    except ValueError:
        return None


def utc_choices(wall, zone):
    # Round trips distinguish a skipped local minute from a repeated one.
    tz = ZoneInfo(zone)
    choices = set()
    for fold in (0, 1):
        try:
            utc = wall.replace(tzinfo=tz, fold=fold).astimezone(UTC)
            if utc.astimezone(tz).replace(tzinfo=None) == wall:
                choices.add(utc.replace(tzinfo=None))
        except OverflowError:
            continue
    return sorted(choices)


@lru_cache(maxsize=16384)
def chronology_key(value, zone=None):
    """UTC ordering key. Keep impossible legacy times and use the earlier fold."""
    instant = parse_minute(value)
    if instant is None:
        return None
    if zone and not value.endswith("Z") and valid_zone(zone):
        choices = utc_choices(instant, zone)
        if choices:
            instant = choices[0]
    return int((instant - EPOCH).total_seconds()) * 1000


def reading_wall_now(zone=None):
    now = datetime.now(ZoneInfo(zone)) if valid_zone(zone) else datetime.now()
    return now.replace(tzinfo=None, second=0, microsecond=0)


class Tariff(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    annualBasePrice: Price
    validFrom: Annotated[str, Field(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")]

    @field_validator("validFrom")
    @classmethod
    def validate_date(cls, value):
        date.fromisoformat(value)
        return value


class GasTariff(Tariff):
    pricePerKwh: Annotated[float, Field(ge=0, le=100)]
    calorificValue: Annotated[float, Field(ge=1, le=25)]
    conditionNumber: Annotated[float, Field(ge=0.1, le=2)]


class UtilityTariff(Tariff):
    pricePerUnit: Price
    wastewaterPricePerM3: Price = 0
    wastewaterAnnualBasePrice: Price = 0


def decode_meter(row):
    meter = dict(row)
    for field in ("gas", "utility"):
        tariff = meter.pop(field + "_tariff")
        meter[field + "Tariff"] = json.loads(tariff) if tariff is not None else None
    return meter


class Problem(Exception):
    """Translatable validation errors are also nested in backup and CSV row reports."""

    def __init__(self, code, **params):
        self.code = code
        self.params = params
        super().__init__(code)

    def report(self):
        return {"code": self.code, **({"params": self.params} if self.params else {})}


def observation_input(value, zone):
    wall = parse_minute(value)
    if not wall:
        raise Problem("date.invalid")
    if not zone or value.endswith("Z"):
        return value
    choices = utc_choices(wall, zone)
    if not choices:
        raise Problem("date.gap")
    if len(choices) > 1:
        raise Problem("date.ambiguous")
    return choices[0].isoformat(timespec="minutes") + "Z"


def validate_time(value, wall_now):
    stamp = parse_minute(value)
    if stamp is None:
        raise Problem("date.invalid")
    # Backups and note edits allow legacy wall times from another calendar.
    cutoff = datetime.now(UTC).replace(tzinfo=None) if value.endswith("Z") else wall_now
    if cutoff is not None and (stamp - cutoff).total_seconds() > 300:
        raise Problem("date.future")


def text(value, limit):
    if not isinstance(value, str) or "\x00" in value or len(value) > limit:
        return False
    try:
        # Match the browser's UTF-16 length limit including astral characters.
        return len(value.encode("utf-16-le")) <= limit * 2
    except UnicodeEncodeError:
        return False


def validate_note(row):
    if not text(row.get("note", ""), 200):
        raise Problem("note.tooLong", max=200)


def validate_name(value):
    if not text(value, 100) or not value.strip():
        raise Problem("name.invalid", min=1, max=100)


def validate_meter(meter):
    kind = meter.get("kind")
    if kind not in METER_KINDS:
        raise Problem("meter.kind")
    validate_name(meter.get("name"))
    serial = meter.get("serial")
    if serial is not None:
        if not isinstance(serial, str) or len(serial.strip()) > 50:
            raise Problem("serial.tooLong", max=50)
        if serial.strip():
            if not re.fullmatch(r"[A-Za-z0-9 ./-]+", serial.strip()):
                raise Problem("serial.chars")
            if kind not in (*KWH_KINDS, "water", "gas"):
                raise Problem("serial.kind")
    size = meter.get("tank_size")
    if size is not None:
        if kind not in ("oil", "gas") and kind not in WOOD_UNITS:
            raise Problem("tank.kind")
        if not number(size) or not 0 < size <= MAX_VALUE:
            raise Problem("tankSize.range", max=MAX_VALUE)
    unit = meter.get("tank_unit")
    if kind in WOOD_UNITS:
        if unit is not None and unit != WOOD_UNITS[kind]:
            raise Problem("tankUnit.invalid")
    elif unit not in (None, "l", "kg"):
        raise Problem("tankUnit.invalid")
    elif unit == "kg" and kind != "gas":
        raise Problem("tankUnit.gasOnly")
    density = meter.get("tank_density")
    if density is not None:
        if kind != "gas":
            raise Problem("density.gasOnly")
        if not number(density) or not 0.3 <= density <= 1:
            raise Problem("density.range", min=0.3, max=1)


def serialize_tariff(tariff, meter, field):
    gas = field == "gasTariff"
    allowed = meter["kind"] == "gas" and not is_tank(meter) if gas else supports_utility(meter)
    if not allowed:
        raise Problem(field + ".meter")
    if tariff is None:
        return None
    try:
        model = (GasTariff if gas else UtilityTariff).model_validate(tariff)
    except ValidationError:
        raise Problem(field + ".invalid") from None
    if not gas and meter["kind"] != "water" and (model.wastewaterPricePerM3 or model.wastewaterAnnualBasePrice):
        raise Problem("utilityTariff.invalid")
    return model.model_dump_json()


def validate_reading(row, meter, wall_now=None):
    validate_time(row.get("read_at"), wall_now)
    if not number(row.get("meter")) or row["meter"] < 0:
        raise Problem("reading.meterInvalid")
    level = row.get("tank_level")
    if level is not None:
        if not supports_stock(meter):
            raise Problem("reading.gaugeNeedsTank")
        if not number(level) or level < 0 or meter["tank_size"] is not None and level > meter["tank_size"]:
            raise Problem("reading.gaugeInvalid")
    validate_note(row)


def validate_level(row, meter, wall_now=None):
    if not supports_stock(meter):
        raise Problem("meter.noTank")
    validate_time(row.get("read_at"), wall_now)
    level = row.get("level")
    if not number(level) or level < 0 or meter["tank_size"] is not None and level > meter["tank_size"]:
        raise Problem("tankLevel.invalid")
    validate_note(row)


def validate_refill(row, meter, wall_now=None):
    if not supports_stock(meter):
        raise Problem("meter.noTank")
    validate_time(row.get("filled_at"), wall_now)
    if not number(row.get("liters")) or not 0 < row["liters"] <= MAX_VALUE:
        raise Problem("refill.amount", max=MAX_VALUE)
    for field, code in (("meter", "meterInvalid"), ("total_eur", "price"), ("level_after", "level")):
        value = row.get(field)
        if value is not None and (not number(value) or value < 0):
            raise Problem("refill." + code)
    if row.get("currency") is not None and row["currency"] not in CURRENCIES:
        raise Problem("refill.currency")
    if meter["kind"] in WOOD_UNITS:
        if meter["tank_size"] is not None and row["liters"] > meter["tank_size"]:
            raise Problem("refill.amount", max=meter["tank_size"])
        if row.get("level_after") is not None and row["level_after"] < row["liters"]:
            raise Problem("refill.belowDelivery")
    if (
        row.get("level_after") is not None
        and meter["tank_size"] is not None
        and row["level_after"] > meter["tank_size"]
    ):
        raise Problem("refill.levelAboveTank")
    validate_note(row)


def check_counter(db, meter, zone, stamp, value, *, delivery=False):
    instant = chronology_key(stamp, zone)
    for table, field in (("readings", "read_at"), ("refills", "filled_at")):
        if table == "refills" and not supports_stock(meter):
            return
        # A delivery can also supply the counter baseline for wood consumption.
        # Do not let it disagree with a simultaneous reading or another delivery.
        verify_same_minute = meter["kind"] in WOOD_UNITS and (delivery or table == "refills")
        if (
            verify_same_minute
            and db.execute(
                f"SELECT 1 FROM {table} WHERE meter_id=%s AND meter<>%s AND chronology_key({field},%s)=%s LIMIT 1",
                (meter["id"], value, zone, instant),
            ).fetchone()
        ):
            raise Problem("reading.counterConflict")
        bounds = db.execute(
            f"""
            SELECT max(meter) FILTER (WHERE chronology_key({field}, %s) < %s) AS previous,
                   min(meter) FILTER (WHERE chronology_key({field}, %s) > %s) AS following
            FROM {table} WHERE meter_id = %s AND meter IS NOT NULL
        """,
            (zone, instant, zone, instant, meter["id"]),
        ).fetchone()
        if bounds["previous"] is not None and value < bounds["previous"]:
            raise Problem("reading.belowPrevious", previous=bounds["previous"])
        if bounds["following"] is not None and value > bounds["following"]:
            raise Problem("reading.aboveNext", next=bounds["following"])


def series_conflict(data, zones, wood_ids):
    """First conflict across all readings, refill counters and gauge observations."""
    counters = defaultdict(list)
    for table in ("readings", "tank_levels", "refills"):
        seen = set()
        for row in data[table]:
            meter_id = row["meter_id"]
            stamp = row["filled_at" if table == "refills" else "read_at"]
            instant = chronology_key(stamp, zones[meter_id])
            key = (meter_id, instant)
            if table != "refills" and key in seen:
                return table, row, Problem("backup.duplicate", table=table)
            seen.add(key)
            if table == "readings" or table == "refills" and row.get("meter") is not None:
                counters[meter_id].append((instant, table, row))
    # Refills within the same minute are unordered, so compare only adjacent groups.
    for meter_id, series in counters.items():
        series.sort(key=lambda entry: entry[0])
        previous = None
        for _, group in groupby(series, key=lambda entry: entry[0]):
            maximum = 0
            same_minute = None
            for _, table, row in group:
                if meter_id in wood_ids and same_minute is not None and row["meter"] != same_minute:
                    return table, row, Problem("reading.counterConflict")
                same_minute = row["meter"]
                if previous is not None and row["meter"] < previous:
                    return table, row, Problem("reading.belowPrevious", previous=previous)
                maximum = max(maximum, row["meter"])
            previous = maximum
    return None
