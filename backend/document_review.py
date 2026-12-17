"""Propose document fields locally and apply only explicitly reviewed, validated changes."""

import hashlib
from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import ledger, rules
from . import ocr_queue as queue
from .core import fail, generation, require_access
from .document_ocr import DOCUMENT_UNITS


class ReviewedRefill(ledger.RefillCreate):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="after")
    def check_payment(self):
        if self.total_eur is not None and not self.currency:
            raise ValueError("Confirm the currency of the delivery")
        if (
            rules.parse_minute(self.filled_at) is None
            or not 0 < self.liters <= rules.MAX_VALUE
            or any(v is not None and v < 0 for v in (self.total_eur, self.level_after, self.meter))
            or self.currency is not None
            and self.currency not in rules.CURRENCIES
            or not rules.text(self.note, 200)
            or self.operationId is not None
            and not ledger.OPERATION_ID.fullmatch(self.operationId)
        ):
            raise ValueError("Invalid delivery details")
        return self


class Review(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    confirmed: bool = Field(json_schema_extra={"const": True})
    provider: str | None = Field(None, min_length=1, max_length=120)
    ocrRevision: str | None = Field(None, pattern="^[a-f0-9]{64}$")
    invoiceDate: str | None = Field(None, pattern="^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    total: float | None = Field(None, ge=0, le=rules.MAX_ID)
    currency: str | None = Field(None, json_schema_extra={"enum": list(rules.CURRENCIES)})
    quantity: float | None = Field(None, gt=0, le=rules.MAX_ID)
    unit: Literal["kWh", "m³", "kg", "rm", "l"] | None = None
    tariff: rules.GasTariff | rules.UtilityTariff | None = None
    refill: ReviewedRefill | None = None

    @field_validator("invoiceDate")
    @classmethod
    def calendar_day(cls, value):
        if value is not None:
            date.fromisoformat(value)
        return value

    @field_validator("provider")
    @classmethod
    def supplier(cls, value):
        if value is None:
            return None
        if not value.isprintable() or not value.strip() or not rules.text(value, 120):
            raise ValueError("Invalid provider")
        return value.strip()

    @model_validator(mode="after")
    def review_fields(self):
        if not self.confirmed or not (self.provider or self.tariff or self.refill or self.total is not None):
            raise ValueError("An explicit review is required")
        if self.refill and (self.tariff or self.total is not None or self.quantity is not None):
            raise ValueError("Use the quantity and paid amount on the delivery")
        if (self.quantity is not None or self.refill is not None) != (self.unit is not None):
            raise ValueError("Confirm the unit for each quantity")
        if (self.total is not None) != (self.currency is not None) or (
            self.currency and self.currency not in rules.CURRENCIES
        ):
            raise ValueError("Confirm the currency for the invoice total")
        if self.tariff and self.currency not in (None, "EUR"):
            raise ValueError("Tariffs are expressed in EUR")
        return self


def document_kind(meter):
    if meter["kind"] == "gas" and rules.is_tank(meter):
        return "lpg_" + meter["tank_unit"]
    return meter["kind"]


def document_proposal(request, meter, document_id, pdf, start=False):
    """Reuse the bounded worker without exposing the original name or any user information in the job path."""
    from .backup import encode

    root = request.app.state.config.ocr_spool
    if not root:
        return {"state": "disabled"}
    kind = document_kind(meter)
    data = ["document", generation(request.state.db), document_id, meter["id"], kind]
    revision = hashlib.sha256(encode(data) + pdf).hexdigest()
    name = f"{revision}-{kind}-doc"
    if not queue.NAME.fullmatch(name):
        fail(422, "meter.kind")
    job = root / name
    try:
        value = queue.enqueue(job, pdf) if start else queue.status(job)
    except ValueError, OSError:
        fail(503, "ocr.unavailable")
    if not value:
        fail(429, "ocr.busy")
    return value if value["state"] == "idle" else {**value, "revision": revision}


def validate_ocr_revision(request, meter, document_id, pdf, revision):
    proposal = document_proposal(request, meter, document_id, pdf)
    if proposal["state"] != "ready" or proposal["revision"] != revision:
        fail(409, "ocr.stale")


def apply_review(request, meter_id, body: Review, time_zone=None):
    """Caller checks OCR revision and document identity and records the review in the same transaction."""
    require_access(request, "meter", meter_id, "manager")
    meter = ledger.get_meter(request.state.db, meter_id)
    if body.unit and body.unit != DOCUMENT_UNITS[document_kind(meter)]:
        raise rules.Problem("tankUnit.invalid")
    if body.refill:
        return ledger.record_refill(request, meter_id, body.refill, time_zone, from_document=True)
    if body.tariff:
        if isinstance(body.tariff, rules.GasTariff):
            change = ledger.GasTariffChange(tariff=body.tariff)
            return ledger.update_tariff(request, meter_id, change, "gasTariff")
        change = ledger.UtilityTariffChange(tariff=body.tariff)
        return ledger.update_tariff(request, meter_id, change, "utilityTariff")
    return None
