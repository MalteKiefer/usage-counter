from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend.db import connect, initialize
from backend.main import create_app


@pytest.fixture
def client(pg_env):
    with TestClient(create_app(pg_env), base_url="http://localhost") as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        assert client.post("/api/objects", json={"name": " Home "}).json() == {
            "name": "Home",
            "id": 1,
            "time_zone": None,
        }
        yield client


def meter(client, kind="water", **extras):
    reply = client.post("/api/objects/1/meters", json={"name": kind, "kind": kind, **extras})
    assert reply.status_code == 201, reply.text
    return reply.json()["id"]


def reading(value=1, stamp="2025-01-01T10:00", key=1, **fields):
    return {"read_at": stamp, "meter": value, "meter_id": key, **fields}


def test_calendar_gaps_folds_and_normalized_order(client):
    meter(client)
    assert client.put("/api/objects/1", json={"time_zone": "Europe/Berlin"}).status_code == 200
    assert client.put("/api/objects/1", json={"time_zone": "UTC"}).json()["error"] == "time.zoneLocked"
    for stamp, error in [
        ("2025-03-30T02:30", "date.gap"),
        ("2025-10-26T02:30", "date.ambiguous"),
        ("2025-02-29T02:30", "date.invalid"),
        ("2099-12-01T01:00Z", "date.future"),
    ]:
        assert client.post("/api/readings", json=reading(1, stamp)).json()["error"] == error
    for value, stamp in [(3, "2025-10-26T01:30Z"), (2, "2025-10-26T00:30Z"), (1, "2025-10-26T01:30")]:
        assert client.post("/api/readings", json=reading(value, stamp)).status_code == 201
    assert [r["read_at"] for r in client.get("/api/objects/1/readings").json()] == [
        "2025-10-25T23:30Z",
        "2025-10-26T00:30Z",
        "2025-10-26T01:30Z",
    ]
    assert client.post("/api/readings", json=reading(1, "2025-10-25T23:30Z")).status_code == 409


@pytest.mark.parametrize("source", ["readings", "tank-levels", "refills"])
def test_zone_change_rechecks_history_in_one_transaction(client, source):
    meter(client, "oil")
    if source == "tank-levels":
        for stamp in ("2025-03-01T12:00", "2025-03-01T11:00Z"):
            assert (
                client.post("/api/meters/1/tank-levels", json={"read_at": stamp, "level": 44}).status_code == 201
            )
    else:
        assert client.post("/api/readings", json=reading(1, "2025-03-01T11:30Z")).status_code == 201
        if source == "readings":
            assert client.post("/api/readings", json=reading(2, "2025-03-01T12:00")).status_code == 201
        else:
            assert (
                client.post(
                    "/api/meters/1/refills", json={"filled_at": "2025-03-01T12:00", "liters": 10, "meter": 2}
                ).status_code
                == 201
            )
    conflict = client.put("/api/objects/1", json={"time_zone": "Europe/Berlin", "name": "Changed"}).json()
    assert conflict["error"] == "time.zoneConflict"
    assert conflict["params"]["meter"] == "oil"
    assert client.get("/api/objects").json() == [{"name": "Home", "id": 1, "time_zone": None}]


def test_atomic_recording_corrections_and_deletes(client, pg_env):
    meter(client)
    meter(client, "power")
    first = client.post("/api/readings", json=[reading(7), reading(9, key=2)])
    assert first.status_code == 201
    assert len(first.json()) == 2
    later = "2025-01-02T10:00"
    conflict = client.post("/api/readings", json=[reading(8, later), reading(5, later, 2)])
    assert conflict.json()["params"] == {
        "index": 2,
        "cause": {"code": "reading.belowPrevious", "params": {"previous": 9}},
    }
    assert len(client.get("/api/objects/1/readings").json()) == 2
    assert client.post("/api/readings", json=[reading(8, later), reading(9, later)]).status_code == 422
    assert client.post("/api/readings", json=reading(8, later)).status_code == 201
    assert client.put("/api/readings/1", json={"meter": 10}).json()["error"] == "reading.aboveNext"
    assert (
        client.put("/api/readings/1", json={"meter": 5.5, "expectedMeter": 7, "note": " new "}).json()["note"]
        == "new"
    )
    for expected in ({"expectedMeter": 7}, {"expectedNote": ""}):
        assert client.put("/api/readings/1", json={"meter": 6, **expected}).status_code == 409
    with connect(pg_env["DATABASE_URL"]) as db:
        assert db.execute("SELECT old_value,new_value,old_note,new_note FROM reading_corrections").fetchall() == [
            (7, 5.5, "", "new")
        ]
    assert client.delete("/api/readings/1").status_code == 204
    assert client.delete("/api/meters/1").status_code == 204
    assert len(client.get("/api/objects/1/readings").json()) == 1
    assert client.delete("/api/objects/1").status_code == 204
    assert client.get("/api/objects").json() == []


def test_tank_capacity_currency_and_idempotent_delivery(client):
    meter(client, "gas", tank_size=100, tank_unit="kg", tank_density=0.56)
    url = "/api/meters/1/refills"
    body = {
        "filled_at": "2025-03-01T01:00",
        "liters": 50,
        "level_after": 80,
        "meter": 12.5,
        "total_eur": 60.3,
        "currency": "CHF",
        "operationId": str(uuid4()),
    }
    for key, value in (
        ("liters", 0),
        ("currency", "ZZZ"),
        ("level_after", 101),
        ("total_eur", -1),
        ("operationId", ""),
    ):
        assert client.post(url, json=body | {key: value}).status_code == 422
    created = client.post(url, json=body)
    assert created.status_code == 201
    assert created.json()["currency"] == "CHF"
    retry = client.post(url, json=body)
    assert retry.status_code == 200 and retry.json() == created.json()
    assert client.post(url, json=body | {"liters": 40}).status_code == 409
    assert client.get("/api/objects/1/refills").json() == [created.json()]
    assert client.post("/api/readings", json=reading(13)).json()["error"] == "reading.aboveNext"
    assert (
        client.post("/api/readings", json=reading(12, "2025-04-01T01:00")).json()["error"]
        == "reading.belowPrevious"
    )
    gauge = {"read_at": "2025-03-01T01:00", "level": 90}
    assert client.post("/api/meters/1/tank-levels", json=gauge).status_code == 201
    assert client.post("/api/meters/1/tank-levels", json=gauge).status_code == 409
    for fields, code in [
        ({"tank_size": 85}, "tankSize.belowLevel"),
        ({"tank_size": None}, "tank.hasEntries"),
        ({"tank_unit": "l"}, "tankUnit.locked"),
    ]:
        assert client.put("/api/meters/1", json=fields).json()["error"] == code
    assert client.delete("/api/refills/1").status_code == 204
    assert client.delete("/api/tank-levels/1").status_code == 204
    assert client.put("/api/meters/1", json={"tank_size": 85}).json()["tank_size"] == 85


@pytest.mark.parametrize(("kind", "unit", "quantity"), [("pellets", "kg", 1120.25), ("firewood", "rm", 2.125)])
def test_wood_stock_capacity_counter_and_delivery(client, kind, unit, quantity):
    meter(client, kind, tank_size=quantity * 2)
    path = "/api/meters/1"
    assert client.get("/api/objects/1/meters").json()[0]["tank_unit"] == unit
    for fields in ({"tank_unit": "l"}, {"tank_density": 0.5}, {"tank_size": 0}):
        assert client.put(path, json=fields).status_code == 422
    tariff = {"validFrom": "2025-01-01", "annualBasePrice": 0, "pricePerUnit": 0.35}
    client.put(path + "/utility-tariff", json={"tariff": tariff}).raise_for_status()
    initial = reading(10, tank_level=quantity / 4)
    client.post("/api/readings", json=initial).raise_for_status()
    day = "2025-01-02T10:00"
    delivery = {"liters": quantity, "filled_at": day, "meter": 11, "operationId": str(uuid4())}
    for fields, code in (
        ({"meter": 9}, "reading.belowPrevious"),
        ({"liters": quantity * 3}, "refill.amount"),
        ({"level_after": quantity * 3}, "refill.levelAboveTank"),
        ({"level_after": quantity / 2}, "refill.belowDelivery"),
    ):
        assert client.post(path + "/refills", json=delivery | fields).json()["error"] == code
    created = client.post(path + "/refills", json=delivery).raise_for_status().json()
    assert created["liters"] == quantity and created["level_after"] is None
    assert client.post(path + "/refills", json=delivery).json() == created
    assert client.put(path, json={"tank_size": quantity / 2}).json()["error"] == "tankSize.belowLevel"
    assert client.post("/api/readings", json=reading(12, day)).json()["error"] == "reading.counterConflict"
    client.post("/api/readings", json=reading(11, day)).raise_for_status()
    assert client.put("/api/readings/2", json={"meter": 12}).json()["error"] == "reading.counterConflict"
    assert client.post("/api/readings", json=reading(10, "2025-01-03T10:00")).status_code == 422
    gauge = {"level": quantity * 1.5, "read_at": "2025-01-04T10:00"}
    assert client.post(path + "/tank-levels", json=gauge | {"level": quantity * 3}).status_code == 422
    client.post(path + "/tank-levels", json=gauge).raise_for_status()
    assert client.put(path, json={"tank_size": quantity}).json()["error"] == "tankSize.belowLevel"
    assert client.put(path, json={"tank_size": None}).json()["utilityTariff"]["pricePerUnit"] == 0.35
    assert client.get("/api/objects/1/tank-levels").json()[0]["level"] == gauge["level"]
    assert client.delete("/api/refills/1").status_code == 204
    assert client.delete("/api/tank-levels/1").status_code == 204
    assert client.get("/api/objects/1/refills").json() == client.get("/api/objects/1/tank-levels").json() == []


def test_wood_upgrade_preserves_cumulative_readings(pg_env):
    with connect(pg_env["DATABASE_URL"]) as db:
        initialize(db)
        db.execute("""
            ALTER TABLE meters DROP CONSTRAINT meters_stock_unit, DROP CONSTRAINT meters_stock_capacity,
                ADD CONSTRAINT meters_tank_unit_check CHECK (tank_unit IN ('l','kg')),
                ADD CONSTRAINT meters_check3 CHECK (tank_size IS NULL OR kind IN ('oil','gas'));
            INSERT INTO objects (name) VALUES ('House');
            INSERT INTO meters (object_id,kind,name) VALUES (1,'pellets','Store'),(1,'firewood','Stack');
            INSERT INTO readings (meter_id,meter,read_at) VALUES
                (1,123.5,'2025-03-04T12:00'),(2,2.25,'2025-03-04T12:00');
            INSERT INTO tank_levels (meter_id,read_at,level) VALUES (2,'2025-03-04T12:00',100);
        """)
        # A manual legacy import with unknown stock units must not be reinterpreted.
        with pytest.raises(psycopg.errors.CheckViolation):
            initialize(db)
        assert db.execute("SELECT tank_unit FROM meters").fetchall() == [("l",), ("l",)]
        db.execute("DELETE FROM tank_levels")
        initialize(db)
        db.execute("UPDATE meters SET tank_size=10 WHERE kind='firewood'")
        initialize(db)
        assert db.execute(
            "SELECT tank_unit,meter,tank_size FROM meters m JOIN readings r ON r.meter_id=m.id ORDER BY m.id"
        ).fetchall() == [("kg", 123.5, None), ("rm", 2.25, 10)]


def test_energy_register_upgrade_preserves_existing_rows_and_checks(pg_env):
    with connect(pg_env["DATABASE_URL"]) as db:
        initialize(db)
        # Reproduce the three constraints from PostgreSQL installations through 5.3.
        db.execute("""
            ALTER TABLE meters
                DROP CONSTRAINT meters_register_kind,
                DROP CONSTRAINT meters_utility_tariff,
                DROP CONSTRAINT meters_stock_unit,
                ADD CONSTRAINT meters_kind_check CHECK (
                    kind IN ('oil','water','power','gas','pellets','firewood')),
                ADD CONSTRAINT meters_check1 CHECK (utility_tariff IS NULL OR
                    (kind IN ('power','water','pellets','firewood') AND sub_of IS NULL
                     AND utility_tariff IS JSON OBJECT)),
                ADD CONSTRAINT meters_stock_unit CHECK (
                    (kind IN ('oil','power','water') AND tank_unit='l') OR
                    (kind='gas' AND tank_unit IN ('l','kg')) OR
                    (kind='pellets' AND tank_unit='kg') OR (kind='firewood' AND tank_unit='rm'));
            INSERT INTO objects (name) VALUES ('House');
            INSERT INTO meters (object_id,kind,name,utility_tariff)
                VALUES (1,'power','Grid','{"pricePerUnit":0.32}');
            INSERT INTO readings (meter_id,meter,read_at) VALUES (1,127.5,'2025-03-04T12:00');
        """)
        before = db.execute("SELECT * FROM meters JOIN readings ON meter_id=meters.id").fetchall()
        initialize(db)
        db.execute("""INSERT INTO meters (object_id,kind,name,utility_tariff)
                      VALUES (1,'pv','PV','{"pricePerUnit":0.08}')""")
        initialize(db)
        assert db.execute("SELECT * FROM meters JOIN readings ON meter_id=meters.id").fetchall() == before
        for change in (
            "kind='unknown'",
            "kind='gas'",
            "tank_unit='kg'",
            "tank_size=100",
            "sub_of=1",
            "utility_tariff='invalid'",
        ):
            with pytest.raises(psycopg.errors.CheckViolation):
                db.execute(f"UPDATE meters SET {change} WHERE kind='pv'")


def test_meter_and_tariff_rules(client):
    meter(client)
    meter(client, sub_of=1)
    for kind in ("gas", "power", "pellets", "firewood"):
        meter(client, kind)
    for fields in [
        {"kind": "water", "sub_of": 2},
        {"kind": "power", "sub_of": 1},
        {"kind": "oil", "tank_unit": "kg"},
        {"kind": "gas", "tank_density": 0.1},
        {"kind": "power", "tank_size": 10},
    ]:
        assert client.post("/api/objects/1/meters", json={"name": "Test", **fields}).status_code == 422
    price = {"annualBasePrice": 30, "validFrom": "2024-02-29", "pricePerUnit": 0.23}
    water = price | {"wastewaterPricePerM3": 1.15, "wastewaterAnnualBasePrice": 3}
    assert client.put("/api/meters/1/utility-tariff", json={"tariff": water}).json()["utilityTariff"] == water
    assert client.put("/api/meters/2/utility-tariff", json={"tariff": price}).status_code == 422
    for key in (4, 5, 6):
        path = f"/api/meters/{key}/utility-tariff"
        assert client.put(path, json={"tariff": water}).status_code == 422
        assert client.put(path, json={"tariff": price}).json()["utilityTariff"]["pricePerUnit"] == 0.23
        assert client.put(path, json={"tariff": None}).json()["utilityTariff"] is None
    gas = {
        "pricePerKwh": 0.09,
        "annualBasePrice": 15,
        "validFrom": "2023-02-28",
        "calorificValue": 11,
        "conditionNumber": 0.95,
    }
    path = "/api/meters/3/gas-tariff"
    for field in [{"validFrom": "2023-02-29"}, {"pricePerKwh": -1}, {"conditionNumber": 0}, {"extra": 0}]:
        assert client.put(path, json={"tariff": gas | field}).json()["error"] == "gasTariff.invalid"
    assert client.put(path, json={"tariff": gas, "ocrRevision": "missing"}).status_code == 409
    assert client.put(path, json={"tariff": gas}).json()["gasTariff"] == gas
    assert client.put("/api/meters/3", json={"tank_size": 500}).status_code == 422
    assert client.put(path, json={"tariff": None}).status_code == 200
    assert client.put("/api/meters/3", json={"tank_size": 500}).status_code == 200
    assert client.put(path, json={"tariff": gas}).status_code == 422


def test_csv_preview_merge_and_formula_escaping(client):
    meter(client)
    url = "/api/objects/1/readings/import"
    first = reading(5, note='=A1,"value"')
    later = reading(6, "2025-01-02T10:00")
    rows = [later, first]
    preview = client.post(url + "/preview", json={"rows": rows}).json()
    assert preview["added"] == 2
    assert client.get("/api/objects/1/readings").json() == []
    merge = {"rows": rows, "confirm": "merge", "previewId": preview["previewId"]}
    assert client.post(url, json=merge | {"rows": [first]}).json()["error"] == "csv.previewChanged"
    assert client.post(url, json=merge).json()["added"] == 2
    assert client.post(url, json=merge).status_code == 409
    assert client.post(url + "/preview", json={"rows": rows}).json()["unchanged"] == 2
    exported = client.get("/api/objects/1/readings.csv")
    assert (
        exported.content
        == b'''meter_id,read_at,meter,note\r\n"1","2025-01-01T10:00","5","'=A1,""value"""\r\n"1","2025-01-02T10:00","6",""\r\n'''
    )
    rows = [first, first, reading(2, key=1234), reading(8, "2025-03-01T01:00"), reading(7, "2025-03-02T01:00")]
    report = client.post(url + "/preview", json={"rows": rows}).json()
    assert [r["error"]["code"] for r in report["rows"] if "error" in r] == [
        "reading.duplicate",
        "meter.unknown",
        "reading.belowPrevious",
    ]
    assert (
        client.post(url, json=merge | {"rows": rows, "previewId": report["previewId"]}).json()["error"]
        == "csv.conflicts"
    )
    assert len(client.get("/api/objects/1/readings").json()) == 2


def test_csv_preview_flags_all_rows_below_running_maximum(client):
    oid = client.post("/api/objects", json={"name": "Haus"}).json()["id"]
    mid = client.post(f"/api/objects/{oid}/meters", json={"kind": "power", "name": "Strom"}).json()["id"]
    rows = [
        {"meter_id": mid, "read_at": "2026-01-01T10:00", "meter": 200, "note": ""},
        {"meter_id": mid, "read_at": "2026-01-02T10:00", "meter": 100, "note": ""},
        {"meter_id": mid, "read_at": "2026-01-03T10:00", "meter": 150, "note": ""},
    ]
    report = (
        client.post(f"/api/objects/{oid}/readings/import/preview", json={"rows": rows}).raise_for_status().json()
    )
    assert report["added"] == 1 and report["conflicts"] == 2
    assert [row["status"] for row in report["rows"]] == ["new", "conflict", "conflict"]
