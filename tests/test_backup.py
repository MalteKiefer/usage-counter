import base64
import json

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend import backup
from backend.core import ApiError
from backend.db import connect
from backend.main import create_app

PDF = b"%PDF-1.7\nSynthetic fixture\n%%EOF\n"


@pytest.fixture
def client(pg_env):
    with TestClient(create_app(pg_env), base_url="http://localhost") as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test", "time_zone": "Europe/Berlin"}).raise_for_status()
        client.post(
            "/api/objects/1/meters", json={"kind": "oil", "name": "Oil", "tank_size": 500}
        ).raise_for_status()
        client.post(
            "/api/readings", json={"read_at": "2020-03-01T10:00", "meter": 100, "meter_id": 1}
        ).raise_for_status()
        yield client


def preview(client, file):
    response = client.post("/api/restore/preview", json=file)
    assert response.status_code == 200, response.text
    return response.json()


def replace(client, file, review):
    return client.post(
        "/api/restore?confirm=replace", json=file, headers={"X-Restore-Preview": review["previewId"]}
    )


def test_review_binds_all_changes_and_preserves_a_recovery_copy(client, pg_env, monkeypatch):
    file = client.get("/api/backup").json()
    assert file["version"] == 6 and file["format"] == "usage-counter-backup"
    assert client.post("/api/restore", json=file).json()["error"] == "restore.unconfirmed"
    assert client.post("/api/restore?confirm=replace", json=file).status_code == 409
    initial = preview(client, file)
    assert replace(client, file | {"exportedAt": "2020-01-01T00:00:00Z"}, initial).status_code == 409
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute(
            "INSERT INTO users(issuer,sub,email,name) VALUES ('test','fixture','reader@example.org','Reader')"
        )
        db.execute("INSERT INTO object_access VALUES(1,1,'viewer')")
        db.execute("INSERT INTO contract_documents VALUES(1,'2025-01-01T00:00:00.000Z',%s)", (PDF,))
        assert replace(client, file, initial).json()["error"] == "backup.previewChanged"
        grant = preview(client, file)
        assert grant["grants"] == 1 and grant["current"]["contractDocuments"] == 1
        db.execute("UPDATE object_access SET role='recorder'")
        assert replace(client, file, grant).status_code == 409
        doc = preview(client, file)
        db.execute("UPDATE contract_documents SET pdf=%s", (PDF.replace(b"fixture", b"updated"),))
        assert replace(client, file, doc).status_code == 409
        same_count = preview(client, file)
        db.execute("UPDATE readings SET note='corrected'")
        assert replace(client, file, same_count).status_code == 409
        expired = preview(client, file)
        with monkeypatch.context() as patch:
            patch.setattr(backup, "now_ms", lambda: int(expired["previewId"].split(".")[0]))
            assert replace(client, file, expired).status_code == 409
        assert client.get("/api/backup/recovery").status_code == 404
        before = client.get("/api/backup").json()
        assert "reader@example.org" not in json.dumps(before)
        result = replace(client, file, preview(client, file))
        assert result.status_code == 200, result.text
        assert result.headers["X-Data-Generation"] != client.headers["X-Data-Generation"]
        assert client.get("/api/backup").json()["data"] == file["data"]
        assert client.get("/api/backup/recovery").json()["data"] == before["data"]
        assert db.execute("SELECT COUNT(*) FROM object_access").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1
    assert client.post("/api/objects", json={"name": "Stale"}).status_code == 409
    client.headers["X-Data-Generation"] = result.headers["X-Data-Generation"]
    assert client.post("/api/objects", json={"name": "New"}).json()["id"] == 2


def test_round_trip_nested_meters_contracts_and_tariffs(client):
    file = client.get("/api/backup").json()
    file["data"]["meters"].extend(
        [
            {"id": 5, "object_id": 1, "name": "Garden", "kind": "water", "sub_of": 4},
            {
                "id": 4,
                "object_id": 1,
                "name": "Main",
                "kind": "water",
                "utilityTariff": {
                    "validFrom": "2024-01-01",
                    "pricePerUnit": 1.5,
                    "annualBasePrice": 90,
                    "wastewaterPricePerM3": 1.4,
                },
            },
        ]
    )
    file["data"]["contract_documents"].append(
        {"meter_id": 4, "uploaded_at": "2025-01-01T00:00:00.000Z", "pdf_base64": base64.b64encode(PDF).decode()}
    )
    incoming = preview(client, file)
    assert incoming["incoming"]["tariffs"] == 1
    result = replace(client, file, incoming)
    assert result.status_code == 200, result.text
    after = client.get("/api/backup").json()["data"]
    assert after["meters"][1]["utilityTariff"]["wastewaterPricePerM3"] == 1.4
    assert after["meters"][2]["sub_of"] == 4
    assert after["contract_documents"] == file["data"]["contract_documents"]


def test_energy_registers_round_trip_as_distinct_cumulative_meters(client):
    kinds = ("heatpump", "heat_output", "pv", "feedin", "solarthermal")
    tariff = {"validFrom": "2024-01-01", "pricePerUnit": 0.08, "annualBasePrice": 0}
    opened = []
    meters = "/api/objects/1/meters"
    for index, kind in enumerate(kinds):
        fields = {"name": kind, "kind": kind, "serial": f"SN {index}"}
        assert client.post(meters, json=fields | {"tank_size": 30}).status_code == 422
        key = client.post(meters, json=fields).raise_for_status().json()["id"]
        url = f"/api/meters/{key}/utility-tariff"
        assert client.put(url, json={"tariff": tariff | {"wastewaterPricePerM3": 3}}).status_code == 422
        client.put(url, json={"tariff": tariff}).raise_for_status()
        opened.append({"meter_id": key, "read_at": "2025-11-01T00:00", "meter": 10})
    observations = client.post("/api/readings", json=opened).raise_for_status().json()
    assert [row["kind"] for row in observations] == list(kinds)
    closed = [
        row | {"read_at": "2025-12-01T00:00", "meter": 10 + kwh}
        for row, kwh in zip(opened, (360, 1260, 312, 74, 140), strict=True)
    ]
    assert client.post("/api/readings", json=closed[0] | {"tank_level": 30}).status_code == 422
    client.post("/api/readings", json=closed).raise_for_status()
    file = client.get("/api/backup").json()
    review = preview(client, file)
    assert review["incoming"]["tariffs"] == len(kinds)
    replace(client, file, review).raise_for_status()
    assert client.get("/api/backup").json()["data"] == file["data"]


def test_wood_migrates_unused_units_and_round_trips_deliveries(client):
    file = client.get("/api/backup").json()
    file["data"]["meters"].extend(
        [
            {"id": 2, "object_id": 1, "name": "Log stack", "kind": "firewood", "tank_unit": "l"},
            {"id": 3, "object_id": 1, "name": "Silo", "kind": "pellets"},
        ]
    )
    file["data"]["readings"].append({"id": 2, "meter_id": 2, "read_at": "2024-01-01T10:00", "meter": 3})
    result = replace(client, file, preview(client, file))
    result.raise_for_status()
    client.headers["X-Data-Generation"] = result.headers["X-Data-Generation"]
    assert [row["tank_unit"] for row in client.get("/api/objects/1/meters").json()] == ["l", "rm", "kg"]
    client.post(
        "/api/meters/2/refills",
        json={"filled_at": "2024-01-01T10:00", "liters": 2.5, "level_after": 4, "meter": 3},
    ).raise_for_status()
    client.post(
        "/api/meters/3/tank-levels", json={"read_at": "2025-03-05T12:00", "level": 2400}
    ).raise_for_status()
    archive = client.get("/api/backup").json()
    result = replace(client, archive, preview(client, archive)).raise_for_status()
    client.headers["X-Data-Generation"] = result.headers["X-Data-Generation"]
    assert client.get("/api/backup").json()["data"] == archive["data"]
    for table, index, field, invalid in [
        ("meters", 1, "tank_unit", "l"),
        ("meters", 2, "tank_unit", "rm"),
        ("refills", 0, "level_after", 1),
        ("refills", 0, "meter", 4),
    ]:
        bad = client.get("/api/backup").json()
        bad["data"][table][index][field] = invalid
        assert client.post("/api/restore/preview", json=bad).status_code == 422


def test_malformed_backups_never_replace_records(client):
    def invalid(change, code, cause=None):
        file = client.get("/api/backup").json()
        change(file["data"])
        response = client.post("/api/restore/preview", json=file)
        assert response.status_code == 422, response.text
        assert response.json()["error"] == code
        if cause:
            assert response.json()["params"]["cause"]["code"] == cause

    invalid(lambda data: data.pop("meters"), "backup.tableMissing")
    invalid(lambda data: data["objects"].append(None), "backup.rowNotObject")
    invalid(lambda data: data["objects"][0].update(id=2**53 - 1), "backup.id")
    invalid(lambda data: data["readings"][0].update(meter_id=2), "backup.row", "backup.missingRef")
    invalid(lambda data: data["readings"][0].update(note="too long" * 75), "backup.row", "note.tooLong")
    invalid(lambda data: data["meters"][0].update(serial=341), "backup.row", "serial.tooLong")
    invalid(
        lambda data: data["contract_documents"].append(
            {"meter_id": 1, "uploaded_at": "2025-01-01T00:00:00.000Z", "pdf_base64": "bm90IGEgUERG"}
        ),
        "backup.contractDocument",
    )
    invalid(
        lambda data: data["readings"].append(
            {"id": 2, "meter_id": 1, "read_at": "2020-03-01T10:00", "meter": 100}
        ),
        "backup.duplicate",
    )
    invalid(
        lambda data: data["refills"].append(
            {"id": 2, "meter_id": 1, "filled_at": "2020-03-02T10:00", "meter": 99, "liters": 5}
        ),
        "backup.row",
        "reading.belowPrevious",
    )
    invalid(
        lambda data: data["refills"].append(
            {"id": 2, "meter_id": 1, "filled_at": "2020-03-02T10:00", "level_after": 501, "liters": 5}
        ),
        "backup.row",
        "tankSize.belowLevel",
    )
    assert len(client.get("/api/objects/1/readings").json()) == 1


def test_rejects_unsafe_recovery_and_rolls_back_errors(client, pg_env, monkeypatch):
    file = client.get("/api/backup").json()
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("INSERT INTO refills(meter_id,filled_at,meter,liters) VALUES(1,'2020-03-02T10:00',99,5)")
        assert replace(client, file, preview(client, file)).json()["error"] == "backup.recoveryInvalid"
        db.execute("UPDATE refills SET meter=100")
    before = client.get("/api/backup").json()["data"]

    def broken(*args, **kwargs):
        raise psycopg.Error("simulated failure")

    monkeypatch.setattr(backup, "reset_sequences", broken)
    assert replace(client, file, preview(client, file)).json()["error"] == "backup.failed"
    assert client.get("/api/backup").json()["data"] == before
    assert client.get("/api/backup/recovery").status_code == 404


def test_legacy_object_tank_becomes_oil_meter(client):
    file = {
        "format": "usage-counter-backup",
        "version": 1,
        "data": {
            "objects": [{"id": 7, "name": "Legacy", "tank_size": 500}],
            "meters": [],
            "readings": [],
            "refills": [{"id": 1, "object_id": 7, "liters": 20, "filled_at": "2024-03-01T15:00"}],
            "tank_levels": [{"id": 2, "object_id": 7, "read_at": "2024-03-02T15:00", "level": 400}],
        },
    }
    result = replace(client, file, preview(client, file))
    assert result.status_code == 200, result.text
    meter = client.get("/api/objects/7/meters").json()[0]
    assert meter["kind"] == "oil" and meter["tank_size"] == 500
    for table in ("refills", "tank-levels"):
        assert client.get(f"/api/objects/7/{table}").json()[0]["meter_id"] == meter["id"]


def test_export_size_guard_closes_read_transaction(client, pg_env):
    with connect(pg_env["DATABASE_URL"]) as db:
        with pytest.raises(ApiError, match="backup.tooLarge"):
            backup.export_backup(db, 120)
        assert db.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
        assert (
            json.loads(backup.export_backup(db, 1024 * 1024))["data"] == client.get("/api/backup").json()["data"]
        )
