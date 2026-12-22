"""OIDC, cookie, preferences and access tests with local signing and HTTP fixtures."""

import hashlib
import json
import re
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx2
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from backend import auth, oidc
from backend.db import connect
from backend.main import create_app

APP = "https://localhost"
ADMIN = "anna@example.org"
MEMBER = "bob@example.org"
SESSION = "__Host-usage_oidc_session"
DEFAULTS = {"lang": "de", "locale": "de-DE", "dates": "dmy", "currency": "EUR"}
CONFIG = {
    "OIDC_ENABLED": "true",
    "OIDC_PROVIDER": "google-workspace",
    "OIDC_GOOGLE_WORKSPACE_DOMAIN": "example.org",
    "OIDC_ISSUER_URL": "https://id.example.org",
    "OIDC_REDIRECT_URL": APP + "/auth/callback",
    "OIDC_CLIENT_ID": "web-test",
    "OIDC_CLIENT_SECRET": "fake-secret",
    "OIDC_ALLOWED_EMAILS": ADMIN.upper() + ", " + MEMBER,
    "AUTH_ADMIN_EMAILS": ADMIN,
    "AUTH_ACCESS_MODE": "scoped",
    "ACCESS_AUDIT_RETENTION_DAYS": "10",
}


@pytest.fixture(scope="module")
def key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


class Provider:
    """The token endpoint checks the browser's challenge before issuing a test ID token."""

    def __init__(self, key):
        self.key = key
        self.signing_key = key
        self.issuer = oidc.GOOGLE_ISSUER
        self.discovery_issuer = None
        self.overrides = {}
        self.code = "fake-authorization-code"
        self.exchanges = 0
        self.picture_requests = 0

    def serve(self, request):
        assert str(request.url).startswith(self.issuer + "/")
        path = request.url.path
        if path == "/.well-known/openid-configuration":
            return httpx2.Response(
                200,
                json={
                    "issuer": self.discovery_issuer or self.issuer,
                    "authorization_endpoint": self.issuer + "/authorize",
                    "token_endpoint": self.issuer + "/token",
                    "jwks_uri": self.issuer + "/keys",
                    "response_types_supported": ["code"],
                    "id_token_signing_alg_values_supported": ["RS256"],
                    "code_challenge_methods_supported": ["S256"],
                    "authorization_response_iss_parameter_supported": True,
                },
            )
        if path == "/keys":
            jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
            return httpx2.Response(200, json={"keys": [{**jwk, "kid": "one"}]})
        if path == "/picture":
            self.picture_requests += 1
            return httpx2.Response(200, headers={"content-type": "image/png"}, content=b"test")
        assert path == "/token" and request.method == "POST"
        self.exchanges += 1
        data = parse_qs(request.content.decode())
        assert data["code"] == [self.code]
        challenge = oidc.b64(hashlib.sha256(data["code_verifier"][0].encode()).digest())
        assert challenge == self.query["code_challenge"][0]
        if self.issuer == oidc.GOOGLE_ISSUER:
            assert data["client_secret"] == [CONFIG["OIDC_CLIENT_SECRET"]]
            assert "authorization" not in request.headers
        else:
            assert "client_secret" not in data
            assert request.headers["authorization"].startswith("Basic ")
        now = int(time.time())
        claims = {
            "iss": self.issuer,
            "sub": self.account.split("@")[0],
            "aud": CONFIG["OIDC_CLIENT_ID"],
            "iat": now,
            "exp": now + 300,
            "nonce": self.query["nonce"][0],
            "email": self.account.upper(),
            "email_verified": True,
            "hd": "example.org",
            "picture": "https://other.example.org/photo",
            **self.overrides,
        }
        token = jwt.encode(claims, self.signing_key, algorithm="RS256", headers={"kid": "one"})
        return httpx2.Response(200, json={"id_token": token})

    def start(self, client, account=ADMIN):
        self.account = account
        response = client.get("/auth/login")
        assert response.status_code == 302
        assert response.headers["location"].startswith(self.issuer + "/authorize?")
        assert "Secure" in response.headers["set-cookie"] and "HttpOnly" in response.headers["set-cookie"]
        self.query = parse_qs(urlsplit(response.headers["location"]).query)
        assert self.query["code_challenge_method"] == ["S256"]
        assert self.query["state"] == [client.cookies.get("__Host-usage_oidc_login")]
        assert ("hd" in self.query) == (self.issuer == oidc.GOOGLE_ISSUER)
        return {"code": self.code, "state": self.query["state"][0], "iss": self.issuer}

    def login(self, client, account=ADMIN):
        response = client.get("/auth/callback", params=self.start(client, account))
        assert response.status_code == 302 and response.headers["location"] == "/"
        return response.cookies[SESSION]


@pytest.fixture
def provider(monkeypatch, key):
    fixture = Provider(key)
    monkeypatch.setattr(
        oidc,
        "httpx2",
        SimpleNamespace(
            Client=lambda **options: httpx2.Client(transport=httpx2.MockTransport(fixture.serve), **options),
            HTTPError=httpx2.HTTPError,
            TimeoutException=httpx2.TimeoutException,
        ),
    )
    return fixture


@pytest.fixture
def client(pg_env, provider):
    with TestClient(create_app({**pg_env, **CONFIG}), base_url=APP, follow_redirects=False) as http:
        yield http


def use_session(client, token):
    client.cookies.clear()
    client.cookies.set(SESSION, token, domain="localhost.local", path="/")


def test_workspace_session_and_preferences(client, provider, pg_env):
    assert client.get("/api/objects").status_code == 401
    first = provider.login(client)
    profile = client.get("/api/session")
    assert re.fullmatch(r"[0-9]{13}", profile.headers["x-session-expires-at"])
    assert "no-store" in profile.headers["cache-control"]
    assert profile.json() == {
        "auth": {"enabled": True, "provider": "google-workspace", "accessMode": "scoped"},
        "user": {"admin": True, "email": ADMIN, "name": ADMIN, "picture": None, "prefs": DEFAULTS},
    }
    assert provider.picture_requests == 0
    headers = {"Origin": APP}
    prefs = {**DEFAULTS, "locale": "en-US", "lang": "en", "currency": "USD"}
    assert client.put("/api/me/preferences", json=prefs).status_code == 403
    assert client.put("/api/me/preferences", json=prefs, headers=headers).json() == prefs
    assert client.put("/api/me/preferences", json={**prefs, "locale": "invalid"}, headers=headers).json() == {
        "error": "prefs.invalid",
        "params": {"field": "locale"},
    }
    assert client.get("/api/session").json()["user"]["prefs"] == prefs
    second = provider.login(client)
    use_session(client, first)
    assert client.get("/api/session").json()["user"] is None
    use_session(client, second)
    with connect(pg_env["DATABASE_URL"]) as db:
        row = db.execute("SELECT token_hash FROM sessions").fetchone()
        assert row[0] == auth.session_hash(client.app.state.config.auth, second) and row[0] != second
        db.execute("UPDATE users SET prefs=%s", (json.dumps({"numbers": "en"}),))
        assert client.get("/api/session").json()["user"]["prefs"] == {**DEFAULTS, "locale": "en-US"}
        db.execute("UPDATE users SET prefs='broken'")
        assert client.get("/api/session").json()["user"]["prefs"] == DEFAULTS
    assert client.post("/auth/logout", headers=headers).status_code == 204
    use_session(client, second)
    assert client.get("/api/session").json()["user"] is None


def test_pocket_id_uses_named_issuer_and_local_picture(pg_env, provider):
    provider.issuer = CONFIG["OIDC_ISSUER_URL"]
    provider.overrides = {"picture": provider.issuer + "/picture", "hd": None}
    config = {**pg_env, **CONFIG, "OIDC_PROVIDER": "pocket-id"}
    with TestClient(create_app(config), base_url=APP, follow_redirects=False) as client:
        provider.login(client)
        profile = client.get("/api/session").json()
        assert profile["auth"]["provider"] == "pocket-id"
        assert profile["user"]["picture"] == "data:image/png;base64,dGVzdA=="
        assert provider.picture_requests == 1
        with connect(pg_env["DATABASE_URL"]) as db:
            db.execute("UPDATE users SET issuer='https://other.example.org'")
        assert client.get("/api/session").json()["user"] is None


def test_provider_claim_failures_are_sanitized(client, provider, caplog):
    for claims, reason in [
        ({"email_verified": False}, "oidc_email_unverified"),
        ({"hd": "other.example.org"}, "oidc_workspace_mismatch"),
        ({"email": "unlisted@example.org"}, "account_not_allowlisted"),
        ({"nonce": "wrong"}, "oidc_token_claim_mismatch"),
        ({"iss": "https://other.example.org"}, "oidc_token_claim_mismatch"),
        ({"aud": "other"}, "oidc_token_claim_mismatch"),
        ({"aud": ["web-test", "other"]}, "oidc_token_claim_mismatch"),
        ({"exp": int(time.time()) - 10}, "oidc_token_timestamp_rejected"),
        ({}, "oidc_signature_invalid"),
    ]:
        caplog.clear()
        provider.overrides = claims
        if not claims:
            provider.signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        params = provider.start(client)
        failure = client.get("/auth/callback", params=params)
        redirect = failure.headers["location"]
        assert re.fullmatch(r"/\?login=(failed|denied)&ref=[a-f0-9]{16}", redirect)
        assert reason in caplog.text and redirect[-16:] in caplog.text
        assert all(
            value not in caplog.text
            for value in (ADMIN, params["state"], params["code"], CONFIG["OIDC_CLIENT_SECRET"])
        )
        assert client.get("/api/session").json()["user"] is None


def test_browser_state_and_response_issuer_precede_token_exchange(client, provider):
    params = provider.start(client)
    for callback in [{**params, "state": "wrong"}, {**params, "iss": "wrong"}, params]:
        response = client.get("/auth/callback", params=callback)
        assert "login=failed" in response.headers["location"]
    assert provider.exchanges == 0
    params = provider.start(client)
    assert client.get("/auth/callback", params=params).headers["location"] == "/"
    assert provider.exchanges == 1


def test_state_expiry_and_removed_account(client, provider, pg_env):
    params = provider.start(client)
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("UPDATE login_states SET created_at=0")
    assert "login=failed" in client.get("/auth/callback", params=params).headers["location"]
    assert provider.exchanges == 0
    cookie = provider.login(client)
    removed = {**pg_env, **CONFIG, "OIDC_ALLOWED_EMAILS": MEMBER, "AUTH_ADMIN_EMAILS": MEMBER}
    with TestClient(create_app(removed), base_url=APP) as other:
        use_session(other, cookie)
        assert other.get("/api/session").json()["user"] is None
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("UPDATE sessions SET expires_at=0")
    assert client.get("/api/objects").status_code == 401


def test_callback_rate_limit_includes_login_reference(client, caplog):
    for _ in range(30):
        assert client.get("/auth/callback").status_code == 303
    caplog.clear()
    limited = client.get("/auth/callback")
    assert limited.status_code == 429
    assert "retry-after" in limited.headers
    assert "rate_limited" in caplog.text and limited.headers["x-login-reference"] in caplog.text


def test_openapi_and_disabled_authentication(pg_env):
    with TestClient(create_app(pg_env), base_url=APP) as client:
        assert client.get("/api/session").json() == {"auth": {"enabled": False}, "user": None}
        assert client.get("/api/admin/access").status_code == 404
        assert client.get("/auth/login").status_code == 404
        spec = client.get("/openapi.json").json()
        schema = spec["components"]["schemas"]
        assert schema["GrantRequest"]["properties"]["role"]["enum"] == ["viewer", "recorder", "manager"]
        assert set(schema["Preferences"]["required"]) == set(DEFAULTS)
        assert schema["DisabledRequest"]["properties"]["disabled"]["type"] == "boolean"
        assert (
            "application/x-www-form-urlencoded"
            in spec["paths"]["/auth/saml/callback"]["post"]["requestBody"]["content"]
        )


def test_scoped_roles_and_account_disablement(client, provider, pg_env):
    admin = provider.login(client)
    headers = {"Origin": APP, "X-Data-Generation": client.get("/api/context").json()["generation"]}
    with connect(pg_env["DATABASE_URL"]) as db:
        oid = db.execute("INSERT INTO objects(name) VALUES ('House') RETURNING id").fetchone()[0]
    client.cookies.clear()
    member = provider.login(client, MEMBER)
    assert client.get("/api/admin/access").status_code == 403
    assert client.get("/api/objects").json() == []
    use_session(client, admin)
    access = client.get("/api/admin/access").json()
    owner, user = access["users"]
    assert owner["admin"] and not owner["canDisable"] and user["canDisable"]
    uid = user["id"]
    grant = f"/api/admin/access/{oid}/{uid}"
    disable = f"/api/admin/users/{uid}/disabled"
    assert client.put(grant, json={"role": "owner"}, headers=headers).json()["error"] == "auth.invalidRole"
    assert (
        client.put(disable, json={"disabled": "true"}, headers=headers).json()["error"]
        == "auth.invalidAccountState"
    )
    assert (
        client.put(
            f"/api/admin/users/{owner['id']}/disabled", json={"disabled": True}, headers=headers
        ).status_code
        == 409
    )
    for role in ["viewer", "recorder", "manager"]:
        assert client.put(grant, json={"role": role}, headers=headers).status_code == 204
        use_session(client, member)
        assert client.get("/api/objects").json()[0]["role"] == role
        use_session(client, admin)
    assert client.delete(grant, headers=headers).status_code == 204
    use_session(client, member)
    assert client.get("/api/objects").json() == []
    use_session(client, admin)
    assert client.post(f"/api/admin/users/{uid}/revoke-sessions", headers=headers).status_code == 204
    use_session(client, member)
    assert client.get("/api/objects").status_code == 401
    member = provider.login(client, MEMBER)
    token = client.post(
        "/api/me/tokens", json={"name": "Test", "scopes": ["ledger:read"]}, headers=headers
    ).json()["token"]
    bearer = {"Authorization": "Bearer " + token}
    assert client.get("/api/objects", headers=bearer).status_code == 200
    use_session(client, admin)
    assert client.put(grant, json={"role": "viewer"}, headers=headers).status_code == 204
    assert client.put(disable, json={"disabled": True}, headers=headers).status_code == 204
    assert client.put(grant, json={"role": "manager"}, headers=headers).status_code == 409
    access = client.get("/api/admin/access").json()
    assert access["grants"] == [] and access["users"][1]["disabled"]
    assert [entry["action"] for entry in access["audit"][:2]] == ["disable_account", "remove_object_access"]
    use_session(client, member)
    assert client.get("/api/objects").status_code == 401
    assert client.get("/api/objects", headers=bearer).status_code == 401
    failure = client.get("/auth/callback", params=provider.start(client, MEMBER))
    assert "login=denied" in failure.headers["location"]
    use_session(client, admin)
    assert client.put(disable, json={"disabled": False}, headers=headers).status_code == 204
    assert client.get("/api/objects", headers=bearer).status_code == 401
    client.cookies.clear()
    provider.login(client, MEMBER)
    assert client.get("/api/objects").json() == []


def test_admin_audit_pagination_and_retention(client, provider, pg_env):
    provider.login(client)
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute(
            """INSERT INTO access_audit(at,actor_id,action)
                      SELECT %s,1,'revoke_sessions' FROM generate_series(1,101)""",
            (auth.now_ms(),),
        )
        db.execute("INSERT INTO access_audit(at,actor_id,action) VALUES (0,1,'revoke_sessions')")
    auth.tick(client.app)
    page = client.get("/api/admin/access").json()
    assert len(page["audit"]) == 100 and page["auditBefore"] == page["audit"][-1]["id"]
    tail = client.get("/api/admin/access", params={"before": page["auditBefore"]}).json()
    assert tail["auditBefore"] is None and len(tail["audit"]) == 1
    assert tail["audit"][0]["id"] < page["auditBefore"]
    for query in ("before=-1", "before=a", "before=1&before=2"):
        assert client.get("/api/admin/access?" + query).status_code == 400


def test_configuration_and_discovery_fail_closed(pg_env, provider, tmp_path):
    for changes in [
        {"OIDC_ALLOWED_EMAILS": ""},
        {"OIDC_ALLOWED_EMAILS": ADMIN + ",invalid"},
        {"AUTH_ADMIN_EMAILS": ""},
        {"AUTH_ADMIN_EMAILS": "other@example.org"},
        {"AUTH_ACCESS_MODE": "invalid"},
        {"OIDC_GOOGLE_WORKSPACE_DOMAIN": "bad domain"},
        {"OIDC_SCOPES": "profile"},
        {"OIDC_REDIRECT_URL": "http://example.org/auth/callback"},
        {"OIDC_REDIRECT_URL": APP + "/elsewhere"},
        {"SESSION_DAYS": "31"},
        {"OIDC_ENABLED": "unexpected"},
        {"OIDC_CLIENT_SECRET": ""},
    ]:
        with pytest.raises(ValueError):
            auth.configure({**CONFIG, **changes})
    secret = tmp_path / "secret"
    secret.write_text("test-from-file\n")
    config = auth.configure({**CONFIG, "OIDC_CLIENT_SECRET_FILE": str(secret)})
    assert config.client_secret == "test-from-file" and config.client_secret not in repr(config)
    provider.discovery_issuer = "https://other.example.org"
    with (
        pytest.raises(RuntimeError, match=r"discovery failed \(reference [a-f0-9]{16}\)"),
        TestClient(create_app({**pg_env, **CONFIG})),
    ):
        pass


def test_workspace_login_across_different_web_replicas(client, provider, pg_env):
    params = provider.start(client)
    with TestClient(create_app({**pg_env, **CONFIG}), base_url=APP, follow_redirects=False) as replica:
        replica.cookies.update(client.cookies)
        callback = replica.get("/auth/callback", params=params)
        assert callback.status_code == 302 and callback.headers["location"] == "/"
        use_session(client, callback.cookies[SESSION])
        assert client.get("/api/session").json()["user"]["email"] == ADMIN


def test_trailing_slash_migrated_issuer_preserves_identity_and_enforces_disable(client, provider, pg_env):
    provider.login(client, ADMIN)
    provider.login(client, MEMBER)
    with connect(pg_env["DATABASE_URL"]) as db:
        member_id = db.execute("SELECT id FROM users WHERE email=%s", (MEMBER,)).fetchone()[0]
        db.execute(
            "UPDATE users SET issuer=%s, email=%s WHERE id=%s",
            (oidc.GOOGLE_ISSUER + "/", MEMBER.upper(), member_id),
        )
        db.execute("INSERT INTO disabled_accounts(user_id) VALUES (%s)", (member_id,))
    client.cookies.clear()
    denied = client.get("/auth/callback", params=provider.start(client, MEMBER))
    assert denied.status_code == 303 and "login=denied" in denied.headers["location"]
    with connect(pg_env["DATABASE_URL"]) as db:
        assert db.execute("SELECT count(*) FROM users WHERE lower(email)=%s", (MEMBER,)).fetchone()[0] == 1
        db.execute("DELETE FROM disabled_accounts WHERE user_id=%s", (member_id,))
        db.execute("UPDATE users SET email=%s WHERE email=%s", (ADMIN.upper(), ADMIN))
    client.cookies.clear()
    provider.login(client, MEMBER)
    with connect(pg_env["DATABASE_URL"]) as db:
        row = db.execute("SELECT id, issuer FROM users WHERE lower(email)=%s", (MEMBER,)).fetchone()
        assert row["id"] == member_id and row["issuer"] == oidc.GOOGLE_ISSUER
    client.cookies.clear()
    provider.login(client, ADMIN)
    access = client.get("/api/admin/access").json()
    assert len(access["users"]) == 2
    assert next(u for u in access["users"] if u["email"].lower() == ADMIN)["canDisable"] is False


def test_logout_callback_and_clock_skew_resilience(client, provider, pg_env):
    provider.login(client, ADMIN)
    params = provider.start(client, MEMBER)
    with connect(pg_env["DATABASE_URL"]) as db:
        # Revoke the prior session while login is in flight and simulate slight HA clock skew.
        db.execute("DELETE FROM sessions")
        db.execute("UPDATE login_states SET created_at=%s", (auth.now_ms() + 10_000,))
    callback = client.get("/auth/callback", params=params)
    assert callback.status_code == 302 and callback.headers["location"] == "/"
    with connect(pg_env["DATABASE_URL"]) as db:
        db.execute("DELETE FROM sessions")
    logout = client.post("/auth/logout", headers={"Origin": APP})
    assert logout.status_code == 204 and f"{SESSION}=;" in logout.headers["set-cookie"]


def test_multiple_forwarded_headers_use_rightmost_proxy_hop():
    import ipaddress
    from types import SimpleNamespace

    from starlette.requests import Request

    from backend.gateway import _client

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/session",
        "headers": [
            (b"x-forwarded-for", b"198.51.100.99"),
            (b"x-forwarded-for", b"203.0.113.7"),
        ],
        "client": ("10.0.0.5", 43210),
    }
    cfg = SimpleNamespace(trusted_proxy_cidrs=[ipaddress.ip_network("10.0.0.0/8")])
    assert _client(Request(scope), cfg) == "203.0.113.7"
