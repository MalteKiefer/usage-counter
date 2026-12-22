"""Exercise document uploads, confirmation and isolated recovery with synthetic files."""

from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from backend import ocr_worker
from backend.main import create_app

PDF = b"%PDF-1.7\nSynthetic new invoice\n%%EOF\n"
TARIFF = {"validFrom": "2025-01-01", "pricePerUnit": 0.31, "annualBasePrice": 60}
FILE = "/api/meters/1/documents"


@pytest.fixture
def client(pg_env, tmp_path):
    with TestClient(
        create_app(pg_env | {"OCR_SPOOL_DIR": str(tmp_path / "ocr")}), base_url="http://localhost"
    ) as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test"}).raise_for_status()
        for meter in [
            {"kind": "power"},
            {"kind": "oil", "tank_size": 3000},
            {"kind": "water"},
            {"kind": "water", "sub_of": 3},
        ]:
            client.post("/api/objects/1/meters", json={"name": meter["kind"], **meter}).raise_for_status()
        yield client


def upload(
    client, *, meter=1, pdf=PDF, kind="invoice", filename="Änderung.pdf", content="application/pdf", **extra
):
    return client.post(
        f"/api/meters/{meter}/documents", files={"file": (filename, pdf, content)}, data={"kind": kind, **extra}
    )


def uploaded(client, **kwargs):
    response = upload(client, **kwargs)
    assert response.status_code == 201, response.text
    return "/api/documents/" + response.json()["id"]


def test_private_library_validation_and_download(client):
    assert client.get("/api/admin/storage").status_code == 403
    assert client.get(FILE).json() == {"documents": [], "targets": []}
    assert upload(client, pdf=b"text").status_code == 422
    assert upload(client, pdf=bytes(2097153)).status_code == 422
    assert upload(client, content="text/plain").status_code == 422
    assert upload(client, filename="../example.pdf").status_code == 422
    assert upload(client, kind="other").status_code == 422
    assert upload(client, meter=4).status_code == 404
    assert upload(client, storageId="a" * 32).status_code == 403
    assert client.post(FILE, json={}).status_code == 415
    path = uploaded(client)
    assert upload(client, filename="other.pdf", kind="contract").status_code == 409
    download = client.get(path + "/file")
    assert download.content == PDF
    assert "sandbox" in download.headers["Content-Security-Policy"]
    assert "%C3%84nderung.pdf" in download.headers["Content-Disposition"]
    assert download.headers["Cache-Control"] == "private, no-store"
    assert client.get(path + "/file?source=remote").status_code == 403
    assert client.get(path + "/file?source=bogus").status_code == 422
    assert len(client.get(FILE).json()["documents"]) == 1
    assert len(client.get("/api/meters/2/documents").json()["documents"]) == 0


def test_ocr_review_is_explicit_ready_and_bound_to_one_document(client, monkeypatch):
    path = uploaded(client)
    other = uploaded(client, pdf=PDF.replace(b"new", b"other"))
    result = client.post(path + "/ocr")
    assert result.status_code == 202
    data = {
        "confirmed": True,
        "tariff": TARIFF,
        "provider": "Stadtwerke",
        "ocrRevision": result.json()["revision"],
    }
    assert client.post(path + "/apply", json=data).status_code == 409
    monkeypatch.setattr(
        ocr_worker, "extract", lambda *_: ("Anbieter: Stadtwerke\nArbeitspreis: 31,00 ct/kWh", False)
    )
    ocr_worker.work(client.app.state.config.ocr_spool)
    status = client.get(path + "/ocr").json()
    assert status["state"] == "ready" and status["suggestions"]["pricePerUnit"]["value"] == 0.31
    assert client.post(other + "/apply", json=data).status_code == 409
    assert client.post(path + "/apply", json=data | {"confirmed": False}).status_code == 422
    assert client.get("/api/backup").json()["data"]["meters"][0].get("utilityTariff") is None
    reviewed = client.post(path + "/apply", json=data).raise_for_status().json()
    assert reviewed["provider"] == "Stadtwerke" and reviewed["appliedAt"]
    assert client.get("/api/backup").json()["data"]["meters"][0]["utilityTariff"]["pricePerUnit"] == 0.31
    assert client.post(path + "/apply", json=data).status_code == 409


def test_atomic_delivery_and_archive_roundtrip(client):
    path = uploaded(client, meter=2, kind="refill")
    delivery = {"filled_at": "2025-05-01T10:00", "liters": 1500, "total_eur": 1800, "currency": "EUR"}
    body = {"confirmed": True, "unit": "l", "refill": delivery}
    assert client.post(path + "/apply", json=body | {"unit": "kg"}).status_code == 422
    assert client.post(path + "/apply", json=body | {"refill": delivery | {"liters": 4000}}).status_code == 422
    assert not client.get("/api/backup").json()["data"]["refills"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: client.post(path + "/apply", json=body).status_code, range(2)))
    assert sorted(results) == [200, 409]
    file = client.get("/api/backup").json()
    assert file["version"] == 6 and len(file["data"]["refills"]) == 1
    item = file["data"]["documents"][0]
    for changes in (
        {"applied_at": None},
        {"filename": "../invalid.pdf"},
        {"meter_id": 4},
        {"pdf_base64": "#"},
        {"review": {"confirmed": False}},
        {"storage_id": "x"},
    ):
        bad = file | {"data": file["data"] | {"documents": [item | changes]}}
        assert client.post("/api/restore/preview", json=bad).status_code == 422
    preview = client.post("/api/restore/preview", json=file).raise_for_status().json()
    assert preview["incoming"]["documents"] == 1
    applied = client.post(
        "/api/restore?confirm=replace", json=file, headers={"X-Restore-Preview": preview["previewId"]}
    )
    assert applied.status_code == 200, applied.text
    client.headers["X-Data-Generation"] = applied.headers["X-Data-Generation"]
    assert client.get(path + "/file").content == PDF
    assert client.post(path + "/apply", json=body).status_code == 409
    assert client.get("/api/backup").json()["data"] == file["data"]
    legacy = file | {"version": 5, "data": {k: v for k, v in file["data"].items() if k != "documents"}}
    assert client.post("/api/restore/preview", json=legacy).json()["incoming"]["documents"] == 0


def test_separate_delivery_receipt_and_invoice_cannot_double_book(client):
    invoice = uploaded(client, meter=2)
    receipt = uploaded(client, meter=2, kind="refill", pdf=PDF.replace(b"invoice", b"receipt"))
    delivery = {"filled_at": "2025-01-19T13:00", "liters": 500, "currency": "EUR", "total_eur": 550}
    body = {"confirmed": True, "unit": "l", "refill": delivery}
    assert client.post(invoice + "/apply", json=body).status_code == 200
    conflict = client.post(receipt + "/apply", json=body)
    assert conflict.status_code == 409 and conflict.json()["error"] == "document.deliveryExists"
    assert client.post(receipt + "/apply", json={"confirmed": True, "provider": "Supplier"}).status_code == 200
    assert len(client.get("/api/backup").json()["data"]["refills"]) == 1


def test_native_application_archive_includes_local_pdf_and_review(client, pg_env, tmp_path):
    import json

    from backend import archive

    path = uploaded(client)
    client.post(path + "/apply", json={"confirmed": True, "tariff": TARIFF}).raise_for_status()
    target = tmp_path / "test.ucarchive"
    archive.export_archive(pg_env["DATABASE_URL"], target)
    data = json.loads(archive.ledger(target, archive.MAX_LEDGER))["data"]
    assert data == client.get("/api/backup").json()["data"]
    assert data["documents"][0]["review"]["tariff"]["pricePerUnit"] == 0.31


def test_legacy_and_library_uploads_share_the_capacity_budget(pg_env):
    with TestClient(create_app(pg_env | {"BACKUP_LIMIT_MB": "1"}), base_url="http://localhost") as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test"}).raise_for_status()
        client.post("/api/objects/1/meters", json={"kind": "power", "name": "Power"}).raise_for_status()
        uploaded(client, pdf=PDF.replace(b"new", b"x" * (512 * 1024 - len(PDF) + 3)))
        assert upload(client).status_code == 413
        response = client.put(
            "/api/meters/1/contract-document", content=PDF, headers={"Content-Type": "application/pdf"}
        )
        assert response.status_code == 413
        assert client.get("/api/backup").status_code == 200


def test_remote_download_reauthorizes_against_fresh_state(pg_env, tmp_path, monkeypatch):
    from backend import document_storage as transport
    from backend.db import connect

    key = tmp_path / "vault.key"
    key.write_bytes(b"k" * 32)
    key.chmod(0o600)
    env = pg_env | {
        "STORAGE_MASTER_KEY_FILE": str(key),
        "OIDC_ENABLED": "true",
        "OIDC_ISSUER_URL": "http://localhost:9999",
        "OIDC_CLIENT_ID": "test-client",
        "OIDC_CLIENT_SECRET": "test-secret",
        "OIDC_REDIRECT_URL": "http://localhost/auth/callback",
        "OIDC_ALLOWED_EMAILS": "admin@example.org",
        "AUTH_ADMIN_EMAILS": "admin@example.org",
    }
    monkeypatch.setattr("backend.oidc.discover", lambda cfg: {"issuer": cfg.issuer})
    store = {}
    monkeypatch.setattr(transport, "put", lambda cfg, k, data: store.__setitem__(k, data))
    with TestClient(create_app(env), base_url="http://localhost") as client:
        with connect(env["DATABASE_URL"]) as db:
            uid = db.execute(
                "INSERT INTO users(issuer,sub,email,name) VALUES (%s,'sub','admin@example.org','Admin') RETURNING id",
                ("http://localhost:9999",),
            ).fetchone()[0]
            from backend import auth

            token = "session-token-value"
            db.execute(
                "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (%s,%s,%s)",
                (auth.session_hash(client.app.state.config.auth, token), uid, auth.now_ms() + 600_000),
            )
        client.cookies.set(client.app.state.config.auth.cookie_name, token)
        client.headers["Origin"] = "http://localhost"
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test"}).raise_for_status()
        client.post("/api/objects/1/meters", json={"kind": "power", "name": "Power"}).raise_for_status()
        target_id = (
            client.post(
                "/api/admin/storage",
                json={
                    "name": "Dropbox",
                    "provider": "dropbox",
                    "config": {"accessToken": "synthetic-token", "prefix": "docs"},
                },
            )
            .raise_for_status()
            .json()["id"]
        )
        doc_path = uploaded(client, storageId=target_id)

        def revoke_mid_download(cfg, k, limit):
            with connect(env["DATABASE_URL"]) as db:
                db.execute("DELETE FROM sessions WHERE user_id=%s", (uid,))
            return store[k]

        monkeypatch.setattr(transport, "get", revoke_mid_download)
        assert client.get(doc_path + "/file?source=remote").status_code == 401


def test_concurrent_library_uploads_share_three_slot_pool(client, monkeypatch):
    import threading

    from backend import contracts

    entered = threading.Barrier(2, timeout=5)
    original = contracts.is_pdf

    def slow_check(pdf):
        entered.wait()
        return original(pdf)

    monkeypatch.setattr(contracts, "is_pdf", slow_check)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [
            pool.submit(upload, client, pdf=PDF.replace(b"new", b"one"), filename="one.pdf"),
            pool.submit(upload, client, pdf=PDF.replace(b"new", b"two"), filename="two.pdf"),
        ]
        statuses = sorted(f.result().status_code for f in futures)
    assert statuses == [201, 201]
