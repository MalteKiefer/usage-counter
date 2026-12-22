"""Synthetic contract attachments, local worker boundaries and explicit tariff review."""

import base64
import json
import os
import re
import time

import pytest
from fastapi.testclient import TestClient

from backend import backup
from backend import ocr_queue as queue
from backend import ocr_worker as worker
from backend.main import create_app

PDF = b"%PDF-1.7\nSynthetic contract\n%%EOF\n"
DOCUMENT = "/api/meters/1/contract-document"
OCR = DOCUMENT + "/ocr"
UTILITY = "/api/meters/1/utility-tariff"
PROPOSAL = {"pricePerUnit": 0.315, "annualBasePrice": 108, "validFrom": "2026-01-01"}


@pytest.fixture
def client(pg_env, tmp_path):
    with TestClient(
        create_app(pg_env | {"OCR_SPOOL_DIR": str(tmp_path / "ocr")}), base_url="http://localhost"
    ) as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Test"}).raise_for_status()
        for meter in [
            {"kind": "power"},
            {"kind": "oil"},
            {"kind": "water"},
            {"kind": "water", "sub_of": 3},
            {"kind": "gas", "tank_size": 500},
        ]:
            client.post("/api/objects/1/meters", json={"name": meter["kind"], **meter}).raise_for_status()
        yield client


def upload(client, data=PDF, key=1, **headers):
    return client.put(
        f"/api/meters/{key}/contract-document",
        content=data,
        headers={"Content-Type": "application/pdf", **headers},
    )


def restore(client, file):
    preview = client.post("/api/restore/preview", json=file).raise_for_status().json()
    response = client.post(
        "/api/restore?confirm=replace", json=file, headers={"X-Restore-Preview": preview["previewId"]}
    )
    response.raise_for_status()
    client.headers["X-Data-Generation"] = response.headers["X-Data-Generation"]
    return response.json()


def test_bounded_private_attachment_and_backup_roundtrip(client):
    assert client.get(DOCUMENT + "/status").json() == {"document": None}
    assert upload(client, **{"Content-Type": "application/json"}).status_code == 415
    assert upload(client, **{"Content-Encoding": "gzip"}).status_code == 415
    assert upload(client, b"%PDF-1.7\nNo trailer").status_code == 422
    assert upload(client, bytes(2 * 1024**2 + 1)).status_code == 413
    assert upload(client, **{"X-Data-Generation": "old"}).status_code == 409
    assert upload(client, key=4).status_code == 404
    assert client.get("/api/meters/4/contract-document/status").status_code == 404
    document = upload(client).raise_for_status().json()["document"]
    assert document["size"] == len(PDF)
    assert client.get(DOCUMENT + "/status").json() == {"document": document}
    response = client.get(DOCUMENT)
    assert response.content == PDF
    assert response.headers["Content-Disposition"] == 'attachment; filename="contract.pdf"'
    assert response.headers["Content-Type"] == "application/pdf"
    assert response.headers["Cache-Control"] == "private, no-store"
    assert "sandbox" in response.headers["Content-Security-Policy"]
    head = client.head(DOCUMENT)
    assert head.status_code == 200 and int(head.headers["Content-Length"]) == len(PDF) and not head.content
    file = client.get("/api/backup").json()
    exported = {"meter_id": 1, "uploaded_at": document["uploadedAt"], "pdf_base64": base64.b64encode(PDF).decode()}
    assert file["data"]["contract_documents"] == [exported]
    for docs in [
        [exported, exported],
        [exported | {"meter_id": 4}],
        [exported | {"uploaded_at": "2026-02-31T12:00:00.000Z"}],
        [exported | {"pdf_base64": exported["pdf_base64"] + " "}],
    ]:
        with pytest.raises(backup.Problem, match="backup.contractDocument"):
            backup.parse_backup(file | {"data": file["data"] | {"contract_documents": docs}})
    incomplete = file | {"data": {key: rows for key, rows in file["data"].items() if key != "contract_documents"}}
    with pytest.raises(backup.Problem, match="backup.tableMissing"):
        backup.parse_backup(incomplete)
    assert backup.parse_backup(incomplete | {"version": 4})["contract_documents"] == []
    assert client.delete(DOCUMENT).status_code == 204
    assert client.get(DOCUMENT).status_code == 404
    assert restore(client, file)["contractDocuments"] == 1
    assert client.get(DOCUMENT).content == PDF
    assert client.delete("/api/objects/1").status_code == 204
    assert client.get("/api/backup").json()["data"]["contract_documents"] == []


@pytest.mark.parametrize("kind", ["pellets", "firewood"])
def test_wood_storage_capacity_does_not_disable_contract_ocr(client, kind):
    key = client.post("/api/objects/1/meters", json={"name": "Storage", "kind": kind, "tank_size": 10}).json()[
        "id"
    ]
    upload(client, key=key).raise_for_status()
    assert client.post(f"/api/meters/{key}/contract-document/ocr").status_code == 202


def test_capacity_accounts_for_replacements(pg_env):
    with TestClient(create_app(pg_env | {"BACKUP_LIMIT_MB": "1"}), base_url="http://localhost") as client:
        client.headers["X-Data-Generation"] = client.get("/api/objects").headers["X-Data-Generation"]
        client.post("/api/objects", json={"name": "Contracts"}).raise_for_status()
        for name in ("One", "Two"):
            client.post("/api/objects/1/meters", json={"kind": "power", "name": name}).raise_for_status()
        document = PDF.replace(b"Synthetic", b"x" * (512 * 1024 - len(PDF) + 9))
        assert len(document) == 512 * 1024
        upload(client, document).raise_for_status()
        assert upload(client, key=2).json()["error"] == "contractDocument.capacity"
        assert client.get(DOCUMENT).content == document
        upload(client).raise_for_status()
        upload(client, key=2).raise_for_status()
        assert client.get(OCR).json() == {"state": "disabled"}


def test_only_explicit_review_applies_current_ready_proposal(client, monkeypatch):
    spool = client.app.state.config.ocr_spool
    assert client.get(OCR).status_code == 404
    for meter_id in (2, 5):
        assert client.get(f"/api/meters/{meter_id}/contract-document/ocr").json() == {"state": "disabled"}
    upload(client).raise_for_status()
    assert client.get(OCR).json() == {"state": "idle"}
    assert client.post(OCR, headers={"X-Data-Generation": "old"}).status_code == 409
    started = client.post(OCR)
    assert started.status_code == 202 and started.json()["state"] == "pending"
    revision = started.json()["revision"]
    assert re.fullmatch(r"[a-f0-9]{64}", revision)
    assert client.post(OCR).json() == started.json()
    job = spool / (revision + "-power")
    assert list(spool.iterdir()) == [job]
    assert (job / "input.pdf").stat().st_mode & 0o777 == 0o600
    fields = {"tariff": PROPOSAL, "ocrRevision": revision}
    assert client.put(UTILITY, json=fields).json()["error"] == "ocr.stale"
    calls = []

    def command(end, program, *args):
        calls.append(program)
        if program == "pdfinfo":
            return "Pages:   2\n"
        if program == "pdftotext":
            return "" if "2" in args else "Der Vertrag enthält eine Titelseite und Kontaktdaten."
        if program == "pdftoppm":
            assert "2400" in args
            args[-1].with_suffix(".png").touch()
            return ""
        assert program == "tesseract" and "deu+eng" in args
        return "Arbeitspreis brutto: 31,50 ct/kWh\nGrundpreis: 9,00 €/Monat\nGültig ab: 01.01.2026"

    monkeypatch.setattr(worker, "command", command)
    worker.work(spool)
    assert calls == ["pdfinfo", "pdftotext", "pdftotext", "pdftoppm", "tesseract"]
    assert list(job.iterdir()) == [job / "result.json"]
    response = client.get(OCR)
    assert response.headers["Cache-Control"] == "private, no-store"
    ready = response.json()
    assert ready["state"] == "ready" and ready["revision"] == revision and not ready["truncated"]
    assert {key: row["value"] for key, row in ready["suggestions"].items()} == PROPOSAL
    assert client.get("/api/objects/1/meters").json()[0]["utilityTariff"] is None
    assert client.put(UTILITY, json=fields).json()["utilityTariff"]["pricePerUnit"] == 0.315
    restore(client, client.get("/api/backup").json())
    assert client.put(UTILITY, json=fields).json()["error"] == "ocr.stale"
    assert client.get(OCR).json() == {"state": "idle"}
    after = client.post(OCR).json()["revision"]
    assert after != revision
    worker.work(spool)
    assert client.get(OCR).json()["state"] == "ready"
    upload(client, PDF.replace(b"Synthetic", b"New")).raise_for_status()
    assert not (spool / (after + "-power")).exists()
    assert client.put(UTILITY, json=fields | {"ocrRevision": after}).status_code == 409
    assert client.get(OCR).json() == {"state": "idle"}


def test_queue_bounds_recovers_claimed_work_and_expires_results(tmp_path, monkeypatch):
    spool = queue.prepare(tmp_path / "queue")
    jobs = [spool / (f"{n:064x}-power") for n in range(7)]
    for job in jobs[:6]:
        assert queue.enqueue(job, PDF) == {"state": "pending"}
    assert queue.enqueue(jobs[-1], PDF) is None
    job = jobs[0]
    (job / "input.pdf").rename(job / "work.pdf")
    calls = []

    def command(end, program, *args):
        if program == "pdfinfo":
            return "Pages: 40"
        assert program == "pdftotext"
        calls.append(program)
        return "Dieser Vertrag enthält eine Anlage und Vertragsdaten."

    monkeypatch.setattr(worker, "command", command)
    worker.work(spool)
    assert len(calls) == 8
    assert queue.status(job) == {"state": "ready", "suggestions": {}, "truncated": True}
    old = time.time() - queue.LIFETIME - 1
    os.utime(job / "result.json", (old, old))
    assert queue.status(job) == {"state": "failed"}
    assert queue.enqueue(jobs[-1], PDF) == {"state": "pending"}
    assert not job.exists()

    def unavailable(*args):
        raise TimeoutError

    monkeypatch.setattr(worker, "command", unavailable)
    worker.work(spool)
    failed = jobs[1]
    assert queue.status(failed) == {"state": "failed"}
    assert list(failed.iterdir()) == [failed / "result.json"]
    queue.write(spool / queue.HEARTBEAT, b"")
    health = worker.health(spool)
    assert health["ready"] and health["queueDepth"] == 5 and health["failedJobs"] == 1
    assert not any(job.name in json.dumps(health) for job in jobs)
    held = jobs[2]
    expired = time.time() - queue.PENDING - 1
    os.utime(held / "input.pdf", (expired, expired))
    (held / "input.pdf").rename(held / "work.pdf")
    assert not worker.health(spool)["ready"]
    assert (held / "work.pdf").exists()


def test_spool_must_be_private_and_cannot_be_a_link(tmp_path):
    with pytest.raises(ValueError, match="absolute"):
        queue.prepare("relative")
    root = queue.prepare(tmp_path / "private")
    assert root.stat().st_mode & 0o777 == 0o700
    alias = tmp_path / "alias"
    alias.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="private"):
        queue.prepare(alias)
    root.chmod(0o750)
    with pytest.raises(ValueError, match="private"):
        queue.prepare(root)
    with pytest.raises(ValueError, match="private"):
        queue.enqueue(root / ("a" * 64 + "-power"), PDF)
    assert root.stat().st_mode & 0o777 == 0o750
    assert not list(root.iterdir())
    setgid = tmp_path / "setgid"
    setgid.mkdir(mode=0o700)
    setgid.chmod(0o2700)
    assert queue.prepare(setgid) == setgid.resolve()
    setgid.chmod(0o2750)
    with pytest.raises(ValueError, match="private"):
        queue.prepare(setgid)


def test_queue_evicts_oldest_completed_job_when_spool_is_full(tmp_path):
    spool = queue.prepare(tmp_path / "full")
    now = time.time()
    for n in range(64):
        job = spool / f"{n:064x}-power"
        job.mkdir(mode=0o700)
        result = job / "result.json"
        queue.write(result, b'{"state":"ready","suggestions":{}}')
        os.utime(result, (now - 1000 + n, now - 1000 + n))
    fresh = spool / f"{64:064x}-power"
    assert queue.enqueue(fresh, PDF) == {"state": "pending"}
    assert not (spool / f"{0:064x}-power").exists()
    assert (spool / f"{1:064x}-power").exists()
    assert fresh.exists()


def test_invalid_or_expired_proposal_cannot_authorize_saving(client):
    upload(client).raise_for_status()
    revision = client.post(OCR).json()["revision"]
    job = client.app.state.config.ocr_spool / (revision + "-power")
    (job / "input.pdf").unlink()
    result = job / "result.json"
    payload = {"tariff": PROPOSAL, "ocrRevision": revision}
    for data in (b"{", bytes(queue.RESULT_LIMIT + 1), b'{"state":"ready","suggestions":[]}'):
        queue.write(result, data)
        assert client.get(OCR).json()["state"] == "failed"
        assert client.put(UTILITY, json=payload).json()["error"] == "ocr.stale"
    queue.write(result, b'{"state":"ready","suggestions":{}}')
    expired = time.time() - queue.LIFETIME - 1
    os.utime(result, (expired, expired))
    assert client.put(UTILITY, json=payload).status_code == 409
    assert client.get("/api/objects/1/meters").json()[0]["utilityTariff"] is None
    client.delete(DOCUMENT).raise_for_status()
    assert not job.exists()
    assert client.put(UTILITY, json=payload).status_code == 409
