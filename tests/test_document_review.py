"""Synthetic invoices, local proposals and explicitly reviewed ledger mutations."""

import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from pydantic import ValidationError

from backend import db, ledger, ocr_queue, ocr_worker, rules
from backend.core import ApiError, transaction
from backend.document_ocr import suggestions
from backend.document_review import Review, apply_review, document_proposal, validate_ocr_revision

OIL = """Lieferant: Heizkraft Muster GmbH
Lieferdatum: 27.01.2025
Rechnungsdatum: 2025-01-28
Heizöl EL schwefelarm 1500 Liter
Rechnungsbetrag brutto: 1.800,00 €"""
REFILL = {"filled_at": "2025-01-27T11:00", "liters": 1500, "total_eur": 1800, "currency": "EUR"}
POWER = {"validFrom": "2025-01-01", "annualBasePrice": 123.12, "pricePerUnit": 0.321}


def fields(text, kind):
    return {key: item["value"] for key, item in suggestions(text, kind).items()}


@pytest.mark.parametrize(
    ("kind", "label"),
    [
        ("heatpump", "Wärmepumpenstrom"),
        ("heat_output", "Wärmeertrag Wärmepumpe"),
        ("solarthermal", "Wärmeertrag Solarthermie"),
        ("pv", "PV-Erzeugung"),
        ("feedin", "Netzeinspeisung"),
    ],
)
def test_energy_ocr_matches_register_and_uses_kwh(kind, label):
    assert fields(f"{label} 1,25 MWh", kind) == {"quantity": 1250, "unit": "kWh"}
    assert not fields(f"{label} 125 kg", kind)
    name = "a" * 64 + "-" + kind
    assert ocr_queue.NAME.fullmatch(name)
    assert ocr_queue.NAME.fullmatch(name + "-doc")["document"] == kind


def test_export_credit_does_not_use_grid_supply_rate_or_base_price():
    invoice = """Netzbezug 382 kWh
    Grundpreis 12 €/Monat
    Arbeitspreis 32 ct/kWh
    Einspeisung 74 kWh
    Einspeisevergütung 8 ct/kWh"""
    assert fields(invoice, "feedin") == {"quantity": 74, "unit": "kWh", "pricePerUnit": 0.08}
    assert fields(invoice, "power") == {
        "quantity": 382,
        "unit": "kWh",
        "pricePerUnit": 0.32,
        "annualBasePrice": 144,
    }


def test_supply_prices_and_payments_stay_separate():
    text = """Stadtwerke Nord GmbH
    Rechnung vom 1.2.2025
    Jahresabschlag 90 EUR
    Grundpreis: 10 €/Monat
    Stromverbrauch: 3,50 MWh
    Gesamtbetrag: 1.300,00 EUR"""
    result = fields(text, "power")
    assert result == {
        "provider": "Stadtwerke Nord GmbH",
        "invoiceDate": "2025-02-01",
        "annualBasePrice": 120,
        "quantity": 3500,
        "unit": "kWh",
        "currency": "EUR",
        "total": 1300,
    }
    assert fields(text + "\nArbeitspreis: 34,2 ct/kWh", "power")["pricePerUnit"] == 0.342
    assert fields("Einzelpreis 35 ct/kWh\nEinzelpreis Vorjahr 20 ct/kWh", "power") == {"pricePerUnit": 0.35}
    water = fields("Verbrauch 25,350 m³\nTrinkwasser 2,35 €/m³\nAbwasser 2,19 €/m³", "water")
    assert water == {"quantity": 25.35, "unit": "m³", "pricePerUnit": 2.35, "wastewaterPricePerM3": 2.19}


@pytest.mark.parametrize(
    ("kind", "line", "qty", "unit", "price"),
    [
        ("oil", "Liefermenge 1.500,00 l\nEinzelpreis 117,30 €/100 l", 1500, "l", 1.173),
        ("oil", "Liefermenge 900 l\nPreis 123,50 EUR/100l", 900, "l", 1.235),
        ("lpg_kg", "Menge 825 kg\nPreis 0,95 CHF je kg", 825, "kg", 0.95),
        ("lpg_l", "Menge 2500 Liter\nGesamt: 1.875,00 EUR", 2500, "l", 0.75),
        ("pellets", "Holzpellets 2,5 t\nPreis 285 EUR/t", 2500, "kg", 0.285),
        ("firewood", "Scheitholz 4,75 Raummeter\nRechnungsbetrag: EUR 475", 4.75, "rm", 100),
    ],
)
def test_unit_normalization_and_delivery_calculation(kind, line, qty, unit, price):
    result = fields(line, kind)
    assert (result["quantity"], result["unit"], result["unitPrice"]) == (qty, unit, price)


@pytest.mark.parametrize(
    ("kind", "line"),
    [
        ("oil", "Liefermenge 1.500 l\nGesamtbetrag netto 800 EUR\nAbschlag 420 EUR"),
        ("lpg_l", "Menge 300 kg\nLiterpreis 3 €/kg"),
        ("gas", "Stromverbrauch 300 kWh"),
        ("oil", "Flüssiggas 500 Liter"),
        ("lpg_kg", "Holzpellets 2,5 t"),
        ("water", "Menge 3 Liter\nGesamtbetrag: -14 EUR"),
        ("firewood", "Brennholz 3 m³\nAnbieter: <script>\nLieferdatum 30.02.2025"),
        ("power", "Anbieter: A GmbH\nLieferant: B GmbH\nRechnungsdatum 2026-03-01\nRechnung vom 20.03.2026"),
    ],
)
def test_no_guesses_from_incompatible_units_net_prices_or_ambiguous_values(kind, line):
    assert not fields(line, kind)


def test_no_cross_currency_totals_and_no_unlabelled_private_values():
    result = fields(OIL + "\nGesamtbetrag 100 CHF", "oil")
    assert not ({"total", "currency", "unitPrice"} & result.keys())
    assert fields("Kunde: Max Mustermann\nID 210 EUR\nLieferant: https://example.invalid", "power") == {}


@pytest.mark.parametrize(
    "values",
    [
        {"confirmed": False, "tariff": POWER},
        {"confirmed": 1, "tariff": POWER},
        {"confirmed": True},
        {"confirmed": True, "provider": "Invisible\u0000name"},
        {"confirmed": True, "provider": "Provider", "invoiceDate": "2025-02-29"},
        {"confirmed": True, "refill": REFILL},
        {"confirmed": True, "refill": REFILL, "unit": "l", "tariff": POWER},
        {"confirmed": True, "refill": REFILL | {"currency": None}, "unit": "l"},
        {"confirmed": True, "refill": REFILL | {"meter_id": 666}, "unit": "l"},
        {"confirmed": True, "total": 34.00, "currency": "USD", "tariff": POWER},
        {"confirmed": True, "total": 10.00, "currency": "XYZ"},
    ],
)
def test_confirmation_and_review_validation(values):
    with pytest.raises(ValidationError):
        Review.model_validate(values)


@pytest.fixture
def review_request(pg_env, tmp_path):
    with db.connect(pg_env["DATABASE_URL"]) as connection:
        db.initialize(connection)
        connection.execute("INSERT INTO objects(name, time_zone) VALUES ('Test', 'Europe/Berlin')")
        connection.execute(
            "INSERT INTO meters(object_id, name, kind) VALUES (1, 'Tank', 'oil'), (1, 'Power', 'power')"
        )
        config = SimpleNamespace(
            ocr_spool=ocr_queue.prepare(tmp_path / "spool"), auth=SimpleNamespace(mode="shared")
        )
        yield SimpleNamespace(
            app=SimpleNamespace(state=SimpleNamespace(config=config)),
            state=SimpleNamespace(db=connection, token=None, user=None),
        )


def test_local_invoice_ocr_is_read_only_and_revision_is_document_bound(review_request, monkeypatch):
    req = review_request
    meter = ledger.get_meter(req.state.db, 1)
    args = (req, meter, uuid4().hex, b"%PDF-1.7\nSynthetic delivery note\n%%EOF")
    spool = req.app.state.config.ocr_spool
    assert document_proposal(*args) == {"state": "idle"}
    pending = document_proposal(*args, start=True)
    revision = pending["revision"]
    assert pending["state"] == "pending"
    with pytest.raises(ApiError, match="ocr.stale"):
        validate_ocr_revision(*args, revision)
    monkeypatch.setattr(ocr_worker, "extract", lambda *_: (OIL, False))
    ocr_worker.work(spool)
    ready = document_proposal(*args)
    assert ready["state"] == "ready"
    assert {key: item.value for key, item in ready["suggestions"].items()} == {
        "provider": "Heizkraft Muster GmbH",
        "deliveryDate": "2025-01-27",
        "invoiceDate": "2025-01-28",
        "total": 1800,
        "currency": "EUR",
        "unitPrice": 1.2,
        "quantity": 1500,
        "unit": "l",
    }
    validate_ocr_revision(*args, revision)
    with pytest.raises(ApiError, match="ocr.stale"):
        validate_ocr_revision(req, meter, uuid4().hex, args[-1], revision)
    with pytest.raises(ApiError, match="ocr.stale"):
        validate_ocr_revision(*args[:-1], b"changed", revision)
    assert req.state.db.execute("SELECT COUNT(*) FROM refills").fetchone()[0] == 0
    payload = {"state": "ready", "suggestions": {"provider": {"value": "<html>", "excerpt": "x"}}}
    ocr_queue.write(next(spool.iterdir()) / "result.json", json.dumps(payload).encode())
    assert not document_proposal(*args)["suggestions"]


def test_review_and_ledger_write_commit_together(review_request):
    req = review_request
    conn = req.state.db
    accepted = Review(confirmed=True, unit="l", refill=REFILL)
    with pytest.raises(RuntimeError), transaction(conn):
        apply_review(req, 1, accepted)
        raise RuntimeError("Could not save acceptance")
    assert conn.execute("SELECT COUNT(*) FROM refills").fetchone()[0] == 0
    with transaction(conn):
        result = apply_review(req, 1, accepted)
        assert result["filled_at"] == "2025-01-27T10:00Z"
        assert result["currency"] == "EUR" and result["total_eur"] == 1800
        assert apply_review(req, 1, Review(confirmed=True, provider="Supplier")) is None
        new = apply_review(req, 2, Review(confirmed=True, tariff=POWER))
        assert new["utilityTariff"]["pricePerUnit"] == 0.321
    with pytest.raises(rules.Problem, match="tankUnit.invalid"), transaction(conn):
        apply_review(req, 1, Review(confirmed=True, unit="kg", refill=REFILL))
    with pytest.raises(rules.Problem, match="date.ambiguous"), transaction(conn):
        apply_review(req, 1, Review(confirmed=True, unit="l", refill=REFILL | {"filled_at": "2025-10-26T02:30"}))
    with pytest.raises(rules.Problem, match="utilityTariff.meter"), transaction(conn):
        apply_review(req, 1, Review(confirmed=True, tariff=POWER))
    req.state.token = {"object_id": 999}
    with pytest.raises(ApiError, match="not_found"), transaction(conn):
        apply_review(req, 1, accepted)
    assert conn.execute("SELECT COUNT(*) FROM refills").fetchone()[0] == 1


def test_review_corrects_an_existing_gas_tariff_only_on_the_selected_meter(review_request):
    req = review_request
    conn = req.state.db
    conn.execute("INSERT INTO meters(object_id, name, kind) VALUES (1, 'Gas', 'gas'), (1, 'Water', 'water')")
    tariff = {
        "validFrom": "2025-01-01",
        "annualBasePrice": 85,
        "pricePerKwh": 0.095,
        "calorificValue": 10.1,
        "conditionNumber": 0.9,
    }
    proposals = fields(
        """Anbieter:Stadtwerke Nord
        Rechnungsdatum: 31.12.2025
        Gasverbrauch: 10000 kWh
        Einzelpreis: 8,25 ct/kWh
        Grundpreis: 95 EUR/Jahr
        Rechnungsbetrag: 920,00 EUR""",
        "gas",
    )
    corrected = {key: proposals.pop(key) for key in ("annualBasePrice", "pricePerKwh")}
    assert proposals["provider"] == "Stadtwerke Nord"
    with transaction(conn):
        apply_review(req, 3, Review(confirmed=True, tariff=tariff))
        apply_review(req, 3, Review(confirmed=True, tariff=tariff | corrected, **proposals))
    assert rules.decode_meter(ledger.get_meter(conn, 3))["gasTariff"] == tariff | {
        "annualBasePrice": 95,
        "pricePerKwh": 0.0825,
    }
    water = POWER | {"pricePerUnit": 2.45, "wastewaterPricePerM3": 3.1, "wastewaterAnnualBasePrice": 5}
    with transaction(conn):
        apply_review(req, 4, Review(confirmed=True, tariff=water))
    assert rules.decode_meter(ledger.get_meter(conn, 4))["utilityTariff"] == water
    assert rules.decode_meter(ledger.get_meter(conn, 2))["utilityTariff"] is None
