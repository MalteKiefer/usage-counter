import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend import archive, water
from backend.core import ApiError
from backend.db import RECOVERY_LOCK, acquire, connect
from backend.main import create_app

PATH = "/api/water-migration"


@pytest.fixture
def client(pg_env):
    with TestClient(create_app(pg_env), base_url="http://localhost") as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test"}).raise_for_status()
        client.post("/api/objects/1/meters", json={"kind": "water", "name": "Water"}).raise_for_status()
        client.post(
            "/api/readings", json={"meter_id": 1, "read_at": "2020-01-01T10:00", "meter": 720}
        ).raise_for_status()
        yield client


def suspect(client):
    client.post(
        "/api/readings", json={"meter_id": 1, "read_at": "2020-01-02T10:00", "meter": 720120, "note": "test"}
    ).raise_for_status()
    return client.get(PATH).json()["suggestedPlan"]


def test_private_water_snapshot_and_correction(client, pg_env):
    assert client.get(PATH).json()["issues"] == []
    plan = suspect(client)
    assert plan == [{"id": 2, "meterId": 1, "readAt": "2020-01-02T10:00", "expected": 720120, "corrected": 720.12}]
    review = client.get(PATH).json()
    assert review["issues"][0]["reasons"] == ["high-daily-rate", "possible-litres-stored-as-cubic-metres"]
    assert client.get("/api/objects/1/readings").json()[1]["meter"] == 720120
    assert client.post(PATH, json={"plan": [plan[0] | {"corrected": 720.2}]}).status_code == 409
    assert client.post(PATH, json={"plan": plan * 2}).status_code == 422
    assert client.post(PATH, json={"plan": []}).status_code == 422
    with connect(client.app.state.config.database_url) as blocker:
        assert acquire(blocker, RECOVERY_LOCK)
        assert client.post(PATH, json={"plan": plan}).status_code == 503
    response = client.post(PATH, json={"plan": plan})
    assert response.status_code == 200, response.text
    assert response.json()["corrected"] == 1
    assert response.headers["X-Data-Generation"] != client.headers["X-Data-Generation"]
    assert client.post(PATH, json={"plan": plan}).json()["error"] == "data.stale"
    assert client.get(PATH).json()["issues"] == []
    folder = Path(pg_env["DATA_DIR"]) / "water-migrations"
    path = folder / response.json()["backup"]
    assert list(folder.iterdir()) == [path]
    assert path.stat().st_mode & 0o777 == 0o600
    before = json.loads(archive.ledger(path, archive.MAX_LEDGER))
    assert before["data"]["readings"][1]["meter"] == 720120
    with connect(pg_env["DATABASE_URL"]) as db:
        assert db.execute("SELECT meter FROM readings ORDER BY id").fetchall() == [(720,), (720.12,)]
        assert db.execute("SELECT old_value,new_value,old_note,new_note FROM reading_corrections").fetchall() == [
            (720120, 720.12, "test", "test")
        ]


def test_short_interval_does_not_trigger_conversion(client):
    client.post(
        "/api/readings", json={"meter_id": 1, "read_at": "2020-01-01T10:01", "meter": 720.12}
    ).raise_for_status()
    result = client.get(PATH).json()
    assert result["issues"][0]["intervalMinutes"] == 1
    assert "short-interval" in result["issues"][0]["reasons"]
    assert result["suggestedPlan"] == []


def test_batched_review_must_be_refreshed(client, pg_env):
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("""INSERT INTO readings(meter_id,read_at,meter)
            SELECT 1,to_char(date '2020-01-01' + i,'YYYY-MM-DD"T"10:00'),720000+i
            FROM generate_series(1,501) AS i""")
    plan = client.get(PATH).json()["suggestedPlan"]
    assert len(plan) == 501
    assert client.post(PATH, json={"plan": plan}).status_code == 422
    assert client.post(PATH, json={"plan": plan[1:]}).status_code == 409
    response = client.post(PATH, json={"plan": plan[:500]})
    assert response.status_code == 200, response.text
    assert response.json()["corrected"] == 500
    remaining = client.get(PATH).json()["suggestedPlan"]
    assert remaining == plan[500:]
    assert client.post(PATH, json={"plan": remaining}).status_code == 409
    client.headers["X-Data-Generation"] = response.headers["X-Data-Generation"]
    assert client.post(PATH, json={"plan": remaining}).json()["corrected"] == 1


def test_reauthorization_after_snapshot_can_cancel_changes(client, pg_env, monkeypatch):
    plan = suspect(client)

    def revoked(request):
        raise ApiError(403, "auth.adminRequired")

    monkeypatch.setattr(water, "reauthorize", revoked)
    assert client.post(PATH, json={"plan": plan}).status_code == 403
    assert client.get(PATH).json()["suggestedPlan"] == plan
    assert not list((Path(pg_env["DATA_DIR"]) / "water-migrations").iterdir())


def test_water_cli_never_overwrites_a_file(client, pg_env, tmp_path, monkeypatch, capsys):
    plan = suspect(client)
    monkeypatch.setenv("DATABASE_URL", pg_env["DATABASE_URL"])
    monkeypatch.setattr(sys, "argv", ["backend.water", "--meter", "1"])
    water.main()
    assert json.loads(capsys.readouterr().out)["suggestedPlan"] == plan
    source = tmp_path / "plan.json"
    backup = tmp_path / "before.ucarchive"
    backup.write_text("existing", encoding="utf-8")
    source.write_text(json.dumps(plan), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", ["backend.water", "--apply", str(source), "--backup", str(backup)])
    with pytest.raises(SystemExit) as failure:
        water.main()
    assert failure.value.code == 1
    assert backup.read_text() == "existing"
    assert client.get(PATH).json()["suggestedPlan"] == plan
    backup.unlink()
    water.main()
    assert json.loads(capsys.readouterr().out)["corrected"] == 1
    assert backup.is_file() and client.get(PATH).json()["suggestedPlan"] == []
