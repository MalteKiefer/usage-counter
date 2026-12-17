"""Cross replica behavior using separate app instances on a single disposable PostgreSQL schema."""

import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi.testclient import TestClient

from backend import auth, scheduler, storage_admin
from backend.db import RECOVERY_LOCK, SCHEDULER_LOCK, acquire, connect
from backend.main import create_app
from tests.test_backup import preview, replace
from tests.test_ledger import meter, reading


@pytest.fixture
def shared(pg_env, tmp_path):
    key = tmp_path / "vault"
    key.write_bytes(secrets.token_bytes(32))
    key.chmod(0o600)
    return {
        **pg_env,
        "WEB_HA_ENABLED": "true",
        "SCHEDULER_ENABLED": "false",
        "STORAGE_MASTER_KEY_FILE": str(key),
    }


def test_ha_fails_closed_for_invalid_or_different_keys(shared, tmp_path):
    assert not create_app(shared).state.config.scheduler_enabled
    with pytest.raises(ValueError, match="separate scheduler"):
        create_app({**shared, "SCHEDULER_ENABLED": "true"})
    with pytest.raises(ValueError, match="STORAGE_MASTER_KEY_FILE"):
        create_app({**shared, "STORAGE_MASTER_KEY_FILE": ""})
    other = tmp_path / "other"
    with pytest.raises(ValueError, match="vault key"):
        create_app({**shared, "STORAGE_MASTER_KEY_FILE": str(other)})
    assert not other.exists()
    for secret in (b"short", secrets.token_bytes(32)):
        other.write_bytes(secret)
        other.chmod(0o600)
        with pytest.raises(ValueError, match="vault key"):
            create_app({**shared, "STORAGE_MASTER_KEY_FILE": str(other)})
    for key in ("WEB_HA_ENABLED", "SCHEDULER_ENABLED"):
        with pytest.raises(ValueError, match=key):
            create_app({**shared, key: "unknown"})


def test_concurrent_startup_and_cross_replica_reviews(shared):
    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(create_app, (shared, shared))
    with TestClient(first, base_url="http://localhost") as a, TestClient(second, base_url="http://localhost") as b:
        generation = a.get("/api/objects").headers["X-Data-Generation"]
        a.headers["X-Data-Generation"] = b.headers["X-Data-Generation"] = generation
        a.post("/api/objects", json={"name": "Example"}).raise_for_status()
        meter(a)
        path = "/api/objects/1/readings/import"
        rows = [reading()]
        csv = a.post(path + "/preview", json={"rows": rows}).raise_for_status().json()
        merge = {"rows": rows, "confirm": "merge", "previewId": csv["previewId"]}
        assert b.post(path, json=merge).json()["added"] == 1
        data = b.get("/api/backup").json()
        review = preview(b, data)
        with connect(shared["DATABASE_URL"]) as blocker:
            assert acquire(blocker, RECOVERY_LOCK)
            assert replace(a, data, review).status_code == 429
        assert replace(a, data, review).status_code == 200
        assert replace(b, data, review).status_code == 409


def test_shared_login_limits_across_replicas(shared):
    with (
        TestClient(create_app(shared), base_url="http://localhost") as a,
        TestClient(create_app(shared), base_url="http://localhost") as b,
    ):
        for index in range(30):
            response = (a if index % 2 else b).get("/auth/login")
            assert response.status_code != 429
        assert ";r=0;" in response.headers["RateLimit"]
        rejected = b.get("/auth/login")
        assert rejected.status_code == 429
        assert int(rejected.headers["Retry-After"]) > 0
        with connect(shared["DATABASE_URL"]) as db:
            db.execute("UPDATE request_limits SET expires_at=now()")
        assert a.get("/auth/login").status_code != 429


def test_leader_election_and_failover(shared, tmp_path, monkeypatch):
    first, second = create_app(shared), create_app(shared)
    a, b = Event(), Event()
    a_ran, b_ran = Event(), Event()
    monkeypatch.setattr(scheduler, "HEARTBEAT", tmp_path / "heartbeat")
    monkeypatch.setattr(scheduler, "POLL", 0.02)
    monkeypatch.setattr(storage_admin, "tick", lambda app: (a_ran if app is first else b_ran).set())
    monkeypatch.setattr(auth, "tick", lambda _: None)
    assert not scheduler.healthy()
    with ThreadPoolExecutor(2) as pool:
        try:
            leader = pool.submit(scheduler.serve, first, a)
            assert a_ran.wait(5)
            assert scheduler.healthy()
            with connect(shared["DATABASE_URL"]) as db:
                assert not acquire(db, SCHEDULER_LOCK)
            standby = pool.submit(scheduler.serve, second, b)
            assert not b_ran.wait(0.2)
            a.set()
            leader.result(timeout=5)
            assert b_ran.wait(5)
            b.set()
            standby.result(timeout=5)
        finally:
            a.set()
            b.set()
    with connect(shared["DATABASE_URL"]) as db:
        assert acquire(db, SCHEDULER_LOCK)
    monkeypatch.setattr(scheduler.time, "time", lambda: scheduler.HEARTBEAT.stat().st_mtime + 60)
    assert not scheduler.healthy()


def test_web_scheduler_opt_out_keeps_compose_default(shared, pg_env, monkeypatch):
    calls = []
    monkeypatch.setattr(storage_admin, "tick", lambda _: calls.append("storage"))
    monkeypatch.setattr(auth, "tick", lambda _: calls.append("auth"))
    with TestClient(create_app({**shared, "TESTING": "false"}), base_url="http://localhost") as web:
        assert web.get("/healthz").status_code == 200
        assert calls == []
    with TestClient(create_app({**pg_env, "TESTING": "false"}), base_url="http://localhost"):
        for _ in range(100):
            if len(calls) == 2:
                break
            time.sleep(0.01)
        assert sorted(calls) == ["auth", "storage"]
