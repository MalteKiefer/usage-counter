"""Exercise the API as a browser owner and as an agent with no cookies."""

import hashlib
import logging
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend import auth, tokens
from backend.core import generation, now_ms
from backend.db import connect
from backend.main import create_app
from backend.openapi import export

ORIGIN = "https://localhost"
TOKEN_PATH = "/api/me/tokens"
JOBS = "/api/admin/storage/jobs"


@pytest.fixture
def signed(pg_env):
    env = {
        **pg_env,
        "OIDC_ENABLED": "true",
        "OIDC_ISSUER_URL": "https://login.example.org",
        "OIDC_REDIRECT_URL": ORIGIN + "/auth/callback",
        "OIDC_CLIENT_ID": "web",
        "OIDC_CLIENT_SECRET": "offline",
        "OIDC_ALLOWED_EMAILS": "admin@example.org,one@example.org",
        "AUTH_ADMIN_EMAILS": "admin@example.org",
        "AUTH_ACCESS_MODE": "scoped",
    }
    app = create_app(env)
    issuer = app.state.config.auth
    browser = TestClient(app, base_url=ORIGIN)
    agent = TestClient(app, base_url=ORIGIN)
    with connect(env["DATABASE_URL"]) as db:
        for index, name in enumerate(("admin", "one"), 1):
            db.execute(
                "INSERT INTO users (issuer,sub,email,name) VALUES (%s,%s,%s,%s)",
                (issuer.issuer, name, name + "@example.org", name),
            )
            db.execute(
                "INSERT INTO sessions VALUES (%s,%s,%s)",
                (auth.session_hash(issuer, name), index, now_ms() + 60000),
            )
        db.execute("INSERT INTO objects (name) VALUES ('House'),('Flat')")
        db.execute("INSERT INTO meters (object_id,kind,name) VALUES (1,'power','Power'),(2,'water','Water')")
        db.execute("INSERT INTO object_access VALUES(1,2,'recorder')")
        browser.cookies.set(issuer.cookie_name, "admin")
        browser.headers.update({"Origin": ORIGIN, "X-Data-Generation": generation(db)})
        yield browser, agent, db
    browser.close()
    agent.close()


def issue(browser, agent, *scopes, bound=None):
    response = browser.post(
        TOKEN_PATH, json={"name": "Automation", "scopes": list(scopes), "objectId": bound, "expiresInDays": 2}
    )
    assert response.status_code == 201
    assert response.headers["Cache-Control"] == "private, no-store"
    secret = response.json()["token"]
    agent.headers.update({"Authorization": "Bearer " + secret})
    context = agent.get("/api/context")
    assert context.status_code == 200
    assert context.json()["objectId"] == bound
    assert set(context.json()["scopes"]) == set(scopes)
    agent.headers.update({"X-Data-Generation": context.json()["generation"]})
    return response.json()["details"]["id"], secret


def test_token_disclosed_once_never_logged_or_exported(signed, caplog):
    browser, agent, db = signed
    caplog.set_level(logging.INFO)
    key, secret = issue(browser, agent, "ledger:read")
    row = db.execute("SELECT digest,last_used_at FROM api_tokens WHERE id=%s", (key,)).fetchone()
    assert row[0] == hashlib.sha256(secret.encode()).digest() and row[1] > 0
    assert agent.get("/api/objects").status_code == 200
    assert agent.post("/api/objects", json={"name": "Blocked"}).status_code == 403
    for route in (TOKEN_PATH, "/api/backup", "/api/admin/access", JOBS, "/api/meters/1/contract-document/status"):
        assert agent.get(route).status_code == 403
    assert agent.post(TOKEN_PATH, json={"name": "Child", "scopes": ["ledger:read"]}).status_code == 403
    for path in (TOKEN_PATH, "/api/backup", "/api/admin/access"):
        assert secret not in browser.get(path).text
    assert browser.delete(f"{TOKEN_PATH}/{key}").status_code == 204
    assert agent.get("/api/context").status_code == 401
    assert secret not in caplog.text
    assert [row[0] for row in db.execute("SELECT action FROM access_audit ORDER BY id")] == [
        "issue_api_token",
        "revoke_api_token",
    ]


def test_property_binding_applies_to_admin_even_with_write_and_a_cookie(signed):
    browser, agent, db = signed
    _, secret = issue(browser, agent, "ledger:read", "ledger:write", "documents:read", bound=1)
    assert [row["id"] for row in agent.get("/api/objects").json()] == [1]
    assert agent.get("/api/objects/2/readings").status_code == 404
    assert agent.get("/api/meters/2/contract-document/status").status_code == 404
    assert agent.get("/api/meters/1/contract-document/status").status_code == 200
    assert agent.delete("/api/objects/1").status_code == 403
    assert agent.post("/api/objects", json={"name": "Other"}).status_code == 403
    assert agent.put("/api/meters/2", json={"name": "Rejected"}).status_code == 404
    assert agent.put("/api/meters/1", json={"name": "New"}).status_code == 200
    assert agent.delete("/api/meters/1/contract-document").status_code == 403
    assert browser.get("/api/objects/2/meters", headers={"Authorization": "Bearer " + secret}).status_code == 404
    assert browser.get("/api/objects", headers={"Authorization": "Bearer wrong"}).status_code == 401
    db.execute("UPDATE backup_state SET generation=%s", (str(uuid4()),))
    assert agent.get("/api/objects").status_code == 401


def test_recheck_roles_expiry_and_ownership(signed):
    browser, agent, db = signed
    admin_key, _ = issue(browser, agent, "access:manage")
    assert agent.get("/api/admin/access").status_code == 200
    cookie = browser.app.state.config.auth.cookie_name
    browser.cookies.set(cookie, "one")
    assert browser.delete(f"{TOKEN_PATH}/{admin_key}").status_code == 404
    for scopes in (["access:manage"], ["ledger:read", "ledger:read"], ["root"]):
        assert browser.post(TOKEN_PATH, json={"name": "Test", "scopes": scopes}).status_code == 403
    key, _ = issue(browser, agent, "ledger:read", "ledger:write", bound=1)
    data = {"meter_id": 1, "meter": 3, "read_at": "2025-01-01T10:00"}
    assert agent.post("/api/readings", json=data).status_code == 201
    db.execute("UPDATE object_access SET role='viewer'")
    assert agent.post("/api/readings", json={**data, "read_at": "2025-01-01T11:00"}).status_code == 404
    db.execute("DELETE FROM object_access")
    assert agent.get("/api/objects").json() == []
    db.execute("UPDATE api_tokens SET expires_at=0 WHERE id=%s", (key,))
    assert agent.get("/api/context").status_code == 401


def test_inventory_uses_meter_roles_and_token_property_scope(signed):
    browser, agent, db = signed
    path = "/api/objects/1/meters"
    meter = {"kind": "firewood", "name": "Stack"}
    key = browser.post(path, json=meter).json()["id"]
    other = browser.post("/api/objects/2/meters", json=meter).json()["id"]
    browser.cookies.set(browser.app.state.config.auth.cookie_name, "one")
    issue(browser, agent, "ledger:read", "ledger:write", bound=1)
    stock = {"read_at": "2025-01-01T10:00", "level": 3}
    assert agent.post(f"/api/meters/{other}/tank-levels", json=stock).status_code == 404
    assert agent.post(f"/api/meters/{key}/tank-levels", json=stock).status_code == 201
    delivery = {"filled_at": "2025-01-02T10:00", "liters": 2}
    assert agent.post(f"/api/meters/{other}/refills", json=delivery).status_code == 404
    assert agent.post(f"/api/meters/{key}/refills", json=delivery).status_code == 201
    assert agent.delete("/api/refills/1").status_code == 404
    assert agent.delete("/api/tank-levels/1").status_code == 404
    db.execute("UPDATE object_access SET role='viewer'")
    assert agent.post(f"/api/meters/{key}/refills", json=delivery).status_code == 404
    assert agent.get("/api/objects/1/refills").json()[0]["liters"] == 2


def test_mandatory_generation_csrf_and_strict_token_input(signed):
    browser, agent, _ = signed
    payload = {"name": "Token", "scopes": ["ledger:read"]}
    for item in (
        {"expiresInDays": 366},
        {"expiresInDays": True},
        {"unknown": "private-value"},
        {"objectId": 1, "scopes": ["preferences:write"]},
        {"objectId": 1, "scopes": ["backups:read"]},
    ):
        result = browser.post(TOKEN_PATH, json={**payload, **item})
        assert result.status_code == 422 and "private-value" not in result.text
    assert (
        browser.post(TOKEN_PATH, json=payload, headers={"Origin": "https://other.example.org"}).status_code == 403
    )
    assert browser.post(TOKEN_PATH, json=payload, headers={"X-Data-Generation": "stale"}).status_code == 409
    issue(browser, agent, "backups:read", "ledger:write")
    assert agent.get(JOBS).status_code == 200 and agent.get("/api/backup").status_code == 200
    assert agent.post(JOBS + "/job/prune").status_code == 403
    assert agent.get(TARGETS).status_code == 403
    assert agent.delete(TARGETS + "/" + "a" * 32).status_code == 403
    del agent.headers["X-Data-Generation"]
    assert agent.post("/api/objects", json={"name": "test"}).status_code == 428


def test_docs_and_public_boundary(pg_env):
    with TestClient(create_app(pg_env), base_url=ORIGIN) as http:
        assert http.get("/api/me/tokens").status_code == 403
        assert http.get("/api/context", headers={"Host": "untrusted.invalid"}).status_code == 403
        assert http.get("/api/context", headers={"Host": "["}).status_code == 403
        assert http.get("/docs").status_code == http.get("/swagger").status_code == 200
        assert "validatorUrl:null" in http.get("/docs/start.js").text
        spec = http.get("/openapi.json").json()
        assert spec == export()
        assert spec["components"]["securitySchemes"]["ApiToken"]["scheme"] == "bearer"
        ids = set()
        for path, methods in spec["paths"].items():
            for method, op in methods.items():
                assert op["operationId"] not in ids
                ids.add(op["operationId"])
                if not path.startswith("/api/"):
                    continue
                required = tokens.action_scope(path, method.upper())
                assert bool(required) == (not path.startswith(TOKEN_PATH))
                if required:
                    assert {"ApiToken": []} in op["security"]
                    expected = [] if required == "identity" else [required]
                    if path == "/api/documents/{id}/apply":
                        expected.append("ledger:write")
                    assert op["x-token-scopes"] == expected
                if method not in ("get", "head") and path != "/api/me/preferences":
                    assert any(
                        header["name"] == "X-Data-Generation" and header["required"] for header in op["parameters"]
                    )
        assert len(ids) >= 70


def test_replacement_revokes_property_key_even_for_reused_ids(signed):
    browser, agent, db = signed
    key, _ = issue(browser, agent, "ledger:read", bound=1)
    original = browser.get("/api/backup").content
    preview = browser.post("/api/restore/preview", content=original, headers={"Content-Type": "application/json"})
    assert preview.status_code == 200
    applied = browser.post(
        "/api/restore?confirm=replace",
        content=original,
        headers={"Content-Type": "application/json", "X-Restore-Preview": preview.json()["previewId"]},
    )
    assert applied.status_code == 200
    assert applied.headers["X-Data-Generation"] == generation(db)
    assert db.execute("SELECT revoked_at FROM api_tokens WHERE id=%s", (key,)).fetchone()[0] is not None
    assert agent.get("/api/objects").status_code == 401


def test_malformed_json_is_redacted_and_distinct_from_invalid_fields(signed):
    browser, _, _ = signed
    response = browser.post(
        TOKEN_PATH, content=b'{"name":"sensitive test value",', headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 400 and response.json() == {"error": "request.invalid"}
    assert response.headers["X-Request-ID"] and response.headers["Cache-Control"] == "private, no-store"
    assert browser.post(TOKEN_PATH, json={"name": "missing scopes"}).status_code == 422


def test_delegation_catalog_matches_schema_and_rejects_unlisted_operations():
    schema = export()["paths"]
    for path, methods in tokens.OPERATIONS.items():
        assert set(methods) == {method.upper() for method in schema[path]}
        for scope in methods.values():
            assert scope in (*tokens.USER_SCOPES, *tokens.ADMIN_SCOPES, "identity")
    assert tokens.action_scope("/api/meters/1/contract-document/ocr", "POST") == "documents:write"
    assert tokens.action_scope("/api/meters/1/contract-document/new", "GET") is None
    assert tokens.action_scope(JOBS + "/demo/check", "PUT") is None
    assert tokens.action_scope("/api/admin/access/new", "GET") is None
    assert tokens.action_scope("/api/objects", "DELETE") is None


def test_only_named_administrators_can_delegate_admin_actions(signed):
    browser, agent, _db = signed
    issue(browser, agent, "backups:read")
    settings = browser.app.state.config.auth
    settings.admin_emails.clear()
    available = browser.get(TOKEN_PATH).json()["availableScopes"]
    assert set(available) == set(tokens.USER_SCOPES)
    assert agent.get("/api/backup").status_code == 403
    assert browser.post(TOKEN_PATH, json={"name": "Test", "scopes": ["access:manage"]}).status_code == 403
    assert browser.post("/api/admin/users/1/revoke-tokens").status_code == 403


def test_admin_revokes_only_target_keys_and_keeps_sessions_and_grants(signed):
    browser, agent, _db = signed
    cookie = browser.app.state.config.auth.cookie_name
    _, admin_secret = issue(browser, agent, "ledger:read")
    browser.cookies.set(cookie, "one")
    for _ in range(2):
        issue(browser, agent, "ledger:read", bound=1)
    revoke = "/api/admin/users/2/revoke-tokens"
    assert browser.post(revoke).status_code == 403
    browser.cookies.set(cookie, "admin")
    assert browser.get("/api/admin/access").json()["users"][1]["activeTokens"] == 2
    assert browser.post(revoke).status_code == browser.post(revoke).status_code == 204
    access = browser.get("/api/admin/access").json()
    assert [u["activeTokens"] for u in access["users"]] == [1, 0]
    assert [event["subject_id"] for event in access["audit"] if event["action"] == "revoke_account_tokens"] == [2]
    assert agent.get("/api/objects").status_code == 401
    assert agent.get("/api/objects", headers={"Authorization": "Bearer " + admin_secret}).status_code == 200
    browser.cookies.set(cookie, "one")
    assert [o["id"] for o in browser.get("/api/objects").json()] == [1]


def test_preview_is_bound_to_one_credential(signed):
    browser, agent, db = signed
    issue(browser, agent, "ledger:write", "backups:restore")
    url = "/api/objects/1/readings/import"
    rows = [{"meter_id": 1, "meter": 5, "read_at": "2025-01-01T10:00"}]
    preview = agent.post(url + "/preview", json={"rows": rows}).json()
    merge = {"rows": rows, "confirm": "merge", "previewId": preview["previewId"]}
    assert browser.post(url, json=merge).status_code == 409
    assert agent.post(url, json=merge).status_code == 200
    original = browser.get("/api/backup").content
    headers = {"Content-Type": "application/json"}
    restore = browser.post("/api/restore/preview", content=original, headers=headers)
    headers["X-Restore-Preview"] = restore.json()["previewId"]
    settings = browser.app.state.config.auth
    db.execute("INSERT INTO sessions VALUES (%s,1,%s)", (auth.session_hash(settings, "other"), now_ms() + 60000))
    browser.cookies.set(settings.cookie_name, "other")
    for http in (agent, browser):
        assert http.post("/api/restore?confirm=replace", content=original, headers=headers).status_code == 409


def test_large_requests_are_checked_before_reserving_upload_capacity(signed, monkeypatch):
    from backend import gateway

    browser, _agent, _db = signed
    execute = gateway._check_upload
    outcomes = []

    def preflight(request, config):
        try:
            execute(request, config)
        finally:
            assert request.state.db is None
            outcomes.append(request.scope["path"])

    monkeypatch.setattr(gateway, "_check_upload", preflight)
    browser.cookies.set(browser.app.state.config.auth.cookie_name, "one")
    assert browser.post("/api/restore/preview", json={}).status_code == 403
    doc = "/api/meters/1/contract-document"
    assert browser.put(doc, content=b"", headers={"Content-Type": "application/pdf"}).status_code == 404
    assert outcomes == ["/api/restore/preview", doc]


DOC_PDF = b"%PDF-1.6\nInvoice\n%%EOF\n"
DOCS = "/api/meters/1/documents"
TARGETS = "/api/admin/storage"


def send_pdf(client, **kwargs):
    return client.post(
        DOCS, files={"file": ("bill.pdf", DOC_PDF, "application/pdf")}, data={"kind": "invoice", **kwargs}
    )


def test_document_permission_boundaries(signed):
    browser, agent, db = signed
    path = "/api/documents/" + send_pdf(browser).raise_for_status().json()["id"]
    issue(browser, agent, "documents:read", bound=2)
    assert agent.get(path + "/file").status_code == 404
    issue(browser, agent, "documents:write", bound=1)
    assert agent.get(path + "/file").status_code == 403
    body = {"provider": "Utility", "confirmed": True}
    assert agent.post(path + "/apply", json=body).status_code == 403
    issue(browser, agent, "documents:read", "documents:write", "ledger:write", bound=1)
    assert agent.get(path + "/file").content == DOC_PDF
    assert agent.post(path + "/apply", json=body).status_code == 200
    assert agent.get(TARGETS).status_code == 403
    browser.cookies.set(browser.app.state.config.auth.cookie_name, "one")
    assert browser.get(path + "/file").status_code == 404
    assert send_pdf(browser).status_code == 404
    db.execute("UPDATE object_access SET role='manager' WHERE user_id=2")
    assert browser.get(path + "/file").status_code == 200
    assert browser.get(TARGETS).status_code == 403


def test_storage_vault_verified_copy_and_portable_restore(signed, monkeypatch, caplog):
    from backend import document_storage

    browser, _, db = signed
    config = {"username": "user", "endpoint": "https://dav.example.org/home", "password": "synthetic-only"}
    body = {"provider": "webdav", "name": "Office", "config": config}
    response = browser.post(TARGETS, json=body)
    assert response.status_code == 201, response.text
    item = response.json()
    key = item["id"]
    path = TARGETS + "/" + key
    assert "password" not in item["config"]
    assert config["password"].encode() not in db.execute("SELECT config FROM storage_targets").fetchone()[0]
    assert config["password"] not in browser.get(TARGETS).text + response.text + caplog.text
    assert browser.post(TARGETS, json=body).status_code == 409
    redacted = body | {"config": item["config"]}
    redirect = redacted | {"config": item["config"] | {"endpoint": "https://new.example.org"}}
    assert browser.put(path, json=redirect).status_code == 422
    assert browser.put(path, json=redacted).status_code == 200
    store = {}

    def dav(cfg, remote, data, limit):
        assert cfg["password"] == config["password"]
        if not remote:
            return b""
        if data is not None:
            assert remote not in store and DOC_PDF not in data and "bill" not in remote
            store[remote] = data
        return store[remote]

    monkeypatch.setattr(document_storage, "_webdav", dav)
    assert browser.post(path + "/test").status_code == 200 and store == {}
    doc = send_pdf(browser).raise_for_status().json()
    url = "/api/documents/" + doc["id"]
    saved = browser.post(url + "/store", json={"storageId": key})
    assert saved.status_code == 200 and saved.json()["storageName"] == "Office"
    assert browser.get(url + "/file?source=remote").content == DOC_PDF
    assert browser.delete(path).status_code == 409
    assert browser.post(url + "/store", json={"storageId": key}).status_code == 409
    assert send_pdf(browser, storageId=key).status_code == 409
    assert browser.put(path, json=redacted | {"config": item["config"] | {"prefix": "renamed"}}).status_code == 409
    assert len(store) == 1
    obj = next(iter(store))
    store[obj] = bytes(len(store[obj]))
    assert browser.get(url + "/file?source=remote").status_code == 502
    assert browser.get(url + "/file").content == DOC_PDF
    assert browser.put(path, json=redacted | {"enabled": False}).status_code == 200
    assert browser.get(DOCS).json()["targets"] == []
    assert browser.get(url + "/file?source=remote").status_code == 409
    backup = browser.get("/api/backup")
    assert key not in backup.text and obj not in backup.text and config["password"] not in backup.text
    file = backup.json()
    preview = browser.post("/api/restore/preview", json=file).raise_for_status().json()
    browser.post(
        "/api/restore?confirm=replace", json=file, headers={"X-Restore-Preview": preview["previewId"]}
    ).raise_for_status()
    assert browser.get(DOCS).json()["documents"][0]["storageId"] is None
    assert browser.get(url + "/file").content == DOC_PDF
    assert browser.get(TARGETS).json()["targets"][0]["id"] == key


def test_external_readback_failure_never_commits_a_false_link(signed, monkeypatch):
    from backend import document_storage

    browser, _, db = signed
    body = {"name": "Archive", "provider": "dropbox", "config": {"accessToken": "fake-token"}}
    key = browser.post(TARGETS, json=body).raise_for_status().json()["id"]
    monkeypatch.setattr(document_storage, "_dropbox", lambda *_: b"incorrect")
    assert send_pdf(browser, storageId=key).status_code == 502
    assert db.execute("SELECT count(*) FROM documents").fetchone()[0] == 0
    data = {}

    def dropbox(cfg, path, body, limit):
        if body:
            data[path] = body
        return data[path]

    monkeypatch.setattr(document_storage, "_dropbox", dropbox)
    assert send_pdf(browser, storageId=key).raise_for_status().json()["storageId"] == key


def test_storage_api_has_one_provider_neutral_contract():
    spec = export()
    paths = spec["paths"]
    assert not any(path.startswith("/api/admin/b2") for path in paths)
    operations = [op for path, methods in paths.items() if path.startswith(TARGETS) for op in methods.values()]
    assert operations and all(op["tags"] == ["Storage"] for op in operations)
    assert all("b2" not in op["operationId"].lower() for op in operations)
    schemas = spec["components"]["schemas"]
    for schema in ("Job", "JobCreate"):
        assert "storageId" in schemas[schema]["required"]
        assert "bucketId" not in schemas[schema]["properties"]
    assert schemas["JobCreate"]["additionalProperties"] is False
    assert set(schemas["Job"]["properties"]["provider"]["enum"]) == {"b2", "s3", "sftp", "dropbox", "webdav"}
    assert paths[JOBS]["get"]["x-token-scopes"] == ["backups:read"]
    assert paths[JOBS]["post"]["x-token-scopes"] == ["backups:manage"]
    for action, scope in (
        ("init", "manage"),
        ("prune-preview", "manage"),
        ("prune", "manage"),
        ("restore", "restore"),
        ("backup", "run"),
        ("test", "run"),
        ("list", "run"),
        ("check", "run"),
    ):
        assert paths[JOBS + "/{job_id}/" + action]["post"]["x-token-scopes"] == ["backups:" + scope]


def test_backup_management_key_cannot_read_or_reconfigure_storage(signed):
    browser, agent, _ = signed
    issue(browser, agent, "backups:read", "backups:manage", "backups:run")
    key = "a" * 32
    for verb, path in (
        ("GET", TARGETS),
        ("POST", TARGETS),
        ("PUT", TARGETS + "/" + key),
        ("DELETE", TARGETS + "/" + key),
        ("POST", TARGETS + "/" + key + "/test"),
    ):
        assert agent.request(verb, path).status_code == 403
    for resource in ("accounts", "buckets"):
        base = TARGETS + "/" + resource
        assert agent.post(base, json={}).status_code == 403
        assert agent.delete(base + "/" + key).status_code == 403
        assert agent.post(base + "/" + key + "/test").status_code == 403
    assert agent.get(JOBS).status_code == 200
    assert agent.get("/api/admin/b2").status_code == 403
    assert browser.get("/api/admin/b2").status_code == 404


def test_storage_permissions_are_explicit_global_and_independent_of_jobs(signed, monkeypatch):
    from backend import document_storage

    browser, agent, _ = signed
    body = {"name": "Fixture", "provider": "dropbox", "config": {"accessToken": "only-for-synthetic-test"}}
    for scope in ("storage:read", "storage:manage"):
        restricted = {"name": "Bound", "scopes": [scope], "objectId": 1}
        denied = browser.post(TOKEN_PATH, json=restricted)
        assert denied.status_code == 422 and denied.json()["error"] == "token.bound"
    issue(browser, agent, "storage:manage")
    assert agent.get(TARGETS).status_code == 403
    assert agent.get(JOBS).status_code == 403
    assert agent.post(JOBS, json={}).status_code == 403
    assert agent.post(JOBS + "/example/backup").status_code == 403
    result = agent.post(TARGETS, json=body)
    assert result.status_code == 201 and body["config"]["accessToken"] not in result.text
    target = TARGETS + "/" + result.json()["id"]
    assert agent.put(target, json=body | {"name": "Renamed", "config": result.json()["config"]}).status_code == 200
    monkeypatch.setattr(document_storage, "test_storage", lambda _: None)
    assert agent.post(target + "/test").status_code == 200
    issue(browser, agent, "storage:read")
    read = agent.get(TARGETS)
    assert read.json()["targets"][0]["name"] == "Renamed" and body["config"]["accessToken"] not in read.text
    assert agent.get(JOBS).status_code == 403
    assert agent.post(TARGETS, json=body).status_code == 403
    assert agent.post(target + "/test").status_code == 403
    assert agent.delete(target).status_code == 403
    issue(browser, agent, "storage:manage")
    assert agent.delete(target).status_code == 200
    browser.app.state.config.auth.admin_emails.clear()
    assert agent.post(TARGETS, json=body).status_code == 403
