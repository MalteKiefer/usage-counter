"""Session authentication for Google Workspace SAML, Google OIDC and Pocket ID."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qs, urlsplit

import psycopg
from fastapi import APIRouter, Request, Response
from fastapi.responses import PlainTextResponse, RedirectResponse
from pydantic import BaseModel, ValidationError
from starlette.concurrency import run_in_threadpool

from . import oidc, saml
from .core import admin, fail, now_ms, transaction
from .db import connect

router = APIRouter(tags=["Sign-in and session"])
logger = logging.getLogger("usage.auth")
SAML_PROVIDER = "google-workspace-saml"
SAML_LOGIN_COOKIE = "__Host-usage_saml_login"
OIDC_TTL = 600
CLOCK_SKEW_MS = 30_000


def issuer_aliases(config):
    """Return the configured issuer and, for root OIDC issuers, its trailing-slash alias."""
    if not config.saml and urlsplit(config.issuer).path in ("", "/"):
        root = config.issuer.removesuffix("/")
        other = root + "/" if config.issuer == root else root
        return (config.issuer, other)
    return (config.issuer,)


class Preferences(BaseModel):
    lang: Literal["de", "en"]
    locale: Literal["de-DE", "de-CH", "en-US", "en-GB", "fr-FR", "es-ES", "it-IT", "nl-NL", "pl-PL", "sv-SE"]
    dates: Literal["dmy", "ymd", "mdy"]
    currency: Literal["EUR", "USD", "GBP", "CHF", "SEK", "PLN"]


class AuthInfo(BaseModel):
    enabled: bool
    provider: Literal["google-workspace", "google-workspace-saml", "pocket-id"] | None = None
    accessMode: Literal["scoped"] | None = None


class SessionUser(BaseModel):
    name: str
    email: str
    admin: bool
    prefs: Preferences
    picture: str | None


class SessionState(BaseModel):
    auth: AuthInfo
    user: SessionUser | None


@dataclass(frozen=True)
class Config:
    enabled: bool
    provider: str
    mode: str
    admin_emails: list[str] = field(repr=False)
    allowed_emails: list[str] = field(repr=False)
    issuer: str = field(repr=False)
    origin: str | None
    cookie_name: str
    secure: bool
    session_days: int
    saml: saml.Config | None = field(repr=False)
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    redirect: str
    scopes: str
    workspace_domain: str

    @property
    def login_cookie(self):
        if self.saml:
            return SAML_LOGIN_COOKIE
        return "__Host-usage_oidc_login" if self.secure else "usage_login"


def _compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def env_flag(env, key, *, default=""):
    value = env.get(key, default)
    if value not in ("true", "1", "false", "0", ""):
        raise ValueError(f"{key} must be true or false")
    return value in ("true", "1")


def _accounts(env, key):
    addresses = list(dict.fromkeys(item.strip().lower() for item in env.get(key, "").split(",") if item.strip()))
    if any(not re.fullmatch(r"[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+", address) for address in addresses):
        raise ValueError(f"{key} must contain comma-separated email addresses")
    return addresses


def configure(env):
    oidc_enabled = env_flag(env, "OIDC_ENABLED")
    saml_enabled = env_flag(env, "SAML_ENABLED")
    provider = env.get("OIDC_PROVIDER") or "pocket-id"
    if provider not in ("pocket-id", "google-workspace"):
        raise ValueError("OIDC_PROVIDER must be pocket-id or google-workspace")
    if oidc_enabled and saml_enabled:
        raise ValueError("Enable either OIDC_ENABLED or SAML_ENABLED")
    allowed = _accounts(env, "OIDC_ALLOWED_EMAILS")
    admins = _accounts(env, "AUTH_ADMIN_EMAILS")
    enabled = oidc_enabled or saml_enabled
    mode = env.get("AUTH_ACCESS_MODE") or "shared"
    if mode not in ("shared", "scoped"):
        raise ValueError("AUTH_ACCESS_MODE must be shared or scoped")
    if mode == "scoped" and (not enabled or not admins):
        raise ValueError("AUTH_ACCESS_MODE=scoped requires sign-in and AUTH_ADMIN_EMAILS")
    if admins and (not enabled or not set(admins).issubset(allowed)):
        raise ValueError("AUTH_ADMIN_EMAILS requires sign-in and must be included in OIDC_ALLOWED_EMAILS")
    if saml_enabled and not allowed:
        raise ValueError("SAML_ENABLED=true requires OIDC_ALLOWED_EMAILS")
    days = env.get("SESSION_DAYS") or "7"
    if not re.fullmatch(r"[0-9]{1,2}", days) or not 1 <= int(days) <= 30:
        raise ValueError("SESSION_DAYS must be a whole number from 1 to 30")
    google = provider == "google-workspace"
    domain = env.get("OIDC_GOOGLE_WORKSPACE_DOMAIN", "").strip().lower() if google else ""
    if domain:
        labels = domain.split(".")
        if (
            len(domain) > 253
            or len(labels) < 2
            or not re.search("[a-z]", labels[-1])
            or any(not re.fullmatch("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)
        ):
            raise ValueError("OIDC_GOOGLE_WORKSPACE_DOMAIN must be a DNS domain")
    issuer = oidc.GOOGLE_ISSUER if google else env.get("OIDC_ISSUER_URL", "")
    redirect = env.get("OIDC_REDIRECT_URL", "")
    client_id = env.get("OIDC_CLIENT_ID", "")
    secret = env.get("OIDC_CLIENT_SECRET", "")
    if path := env.get("OIDC_CLIENT_SECRET_FILE"):
        try:
            secret = Path(path).read_text(encoding="utf-8").strip()
        except OSError, UnicodeError:
            raise ValueError("OIDC_CLIENT_SECRET_FILE must be readable") from None
    scopes = env.get("OIDC_SCOPES", "openid profile email")
    if oidc_enabled:
        required = {
            "OIDC_CLIENT_ID": client_id,
            "OIDC_CLIENT_SECRET": secret,
            "OIDC_REDIRECT_URL": redirect,
            "OIDC_ALLOWED_EMAILS": allowed,
        }
        if google:
            required = {"OIDC_GOOGLE_WORKSPACE_DOMAIN": domain, **required}
        else:
            required = {"OIDC_ISSUER_URL": issuer, **required}
        if missing := [key for key, value in required.items() if not value]:
            raise ValueError("OIDC_ENABLED=true, missing " + ", ".join(missing))
        if not {"openid", "email"}.issubset(scopes.split()):
            raise ValueError("OIDC_SCOPES must include openid and email")
    for key, value in (("OIDC_ISSUER_URL", issuer), ("OIDC_REDIRECT_URL", redirect)):
        if value:
            try:
                oidc.origin(value)
                if urlsplit(value).query or (
                    key == "OIDC_REDIRECT_URL" and urlsplit(value).path != "/auth/callback"
                ):
                    raise ValueError()
            except ValueError:
                raise ValueError(f"{key} must point to a valid https endpoint, or http on localhost") from None
    saml_config = saml.configure(env) if saml_enabled else None
    if saml_config:
        issuer = _compact([SAML_PROVIDER, saml_config.issuer, saml_config.entity])
        provider = SAML_PROVIDER
        redirect = saml_config.acs
    if not enabled:
        provider = "none"
    app_origin = oidc.origin(redirect) if redirect else None
    secure = bool(app_origin and app_origin.startswith("https://"))
    cookie_name = (
        "__Host-usage_saml_session"
        if saml_enabled
        else ("__Host-usage_oidc_session" if secure else "usage_session")
    )
    return Config(
        enabled,
        provider,
        mode,
        admins,
        allowed,
        issuer,
        app_origin,
        cookie_name,
        secure,
        int(days),
        saml_config,
        client_id,
        secret,
        redirect,
        scopes,
        domain,
    )


def _log(event, level="warn", **fields):
    message = _compact({"level": level, "event": event, **fields})
    logger.log({"warn": logging.WARNING, "error": logging.ERROR, "info": logging.INFO}[level], message)


def _reference(config, phase, reason):
    ref = secrets.token_hex(8)
    _log("auth.login_failed", provider=config.provider, phase=phase, reason=reason, reference=ref)
    return ref


def initialize(app):
    settings = app.state.config
    config = settings.auth
    warning = (
        "private_network_required"
        if not config.enabled
        else ("all_accounts_are_administrators" if not config.admin_emails else None)
    )
    _log(
        "access.policy",
        "warn" if warning else "info",
        warning=warning,
        provider=config.provider,
        mode=config.mode,
        namedAdmins=len(config.admin_emails),
        allowedAccounts=len(config.allowed_emails),
        additionalHosts=len(settings.allowed_hosts),
        trustedProxies=len(settings.trusted_proxy_cidrs),
        auditRetentionDays=settings.audit_retention_days,
    )
    if config.enabled and not config.saml:
        try:
            app.state.discovery = oidc.discover(config)
        except oidc.PROVIDER_ERRORS:
            reference = _reference(config, "startup", "discovery_failed")
            raise RuntimeError(f"OpenID Connect discovery failed (reference {reference})") from None


def tick(app):
    settings = app.state.config
    if settings.auth.saml:
        status = settings.auth.saml.signing_status()
        if not status["activeKeys"] or status["expiresSoon"]:
            event = "auth.signing_keys_expiring" if status["activeKeys"] else "auth.signing_keys_unavailable"
            _log(
                event,
                "warn" if status["activeKeys"] else "error",
                provider=SAML_PROVIDER,
                activeKeys=status["activeKeys"],
                usableUntil=status["usableUntil"],
            )
    if settings.audit_retention_days:
        with closing(connect(settings.database_url)) as db:
            db.execute(
                "DELETE FROM access_audit WHERE at < %s", (now_ms() - settings.audit_retention_days * 86400000,)
            )


def _digest(value):
    return oidc.b64(hashlib.sha256(value.encode()).digest())


def session_hash(config, token):
    # Existing sessions retain the exact provider binding used by 4.x.
    if config.saml:
        return _digest(_compact([config.issuer, token]))
    if config.provider == "google-workspace":
        return _digest(
            _compact([config.provider, config.issuer, config.client_id, config.workspace_domain, token])
        )
    return _digest(token)


def _cookie(request, name):
    values = [
        part.strip().partition("=")[2]
        for line in request.headers.getlist("cookie")
        for part in line.split(";")
        if part.strip().startswith(name + "=")
    ]
    return values[0] if len(values) == 1 and values[0] else None


def review_principal(request):
    """Bind confirmations to one credential. Never put this value in logs or responses."""
    user = request.state.user
    if not user:
        return None
    if request.state.token:
        return (user["id"], "token", request.state.token["id"])
    config = request.app.state.config.auth
    return (user["id"], "session", session_hash(config, _cookie(request, config.cookie_name)))


def load_user(request):
    config = request.app.state.config.auth
    token = _cookie(request, config.cookie_name) if config.enabled else None
    if not token:
        return None
    row = request.state.db.execute(
        """
        SELECT u.id, u.issuer, u.sub, u.email, u.name, u.prefs, s.expires_at
        FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=%s AND s.expires_at>%s
        AND NOT EXISTS(SELECT 1 FROM disabled_accounts WHERE user_id=u.id)
    """,
        (session_hash(config, token), now_ms()),
    ).fetchone()
    if not row or row["email"].lower() not in config.allowed_emails:
        return None
    if row["issuer"] not in issuer_aliases(config):
        return None
    return dict(row)


def _stored_prefs(raw):
    default = {"lang": "de", "locale": "de-DE", "dates": "dmy", "currency": "EUR"}
    try:
        stored = json.loads(raw)
        if isinstance(stored, dict):
            if stored.get("numbers") == "en":
                stored.setdefault("locale", "en-US")
            return Preferences.model_validate({**default, **stored}).model_dump()
    except ValidationError, TypeError, ValueError, RecursionError:
        pass
    return default


@router.get("/api/session", response_model=SessionState, response_model_exclude_unset=True)
def session(request: Request, response: Response):
    """Return sign-in availability and the current profile, or a null user for visitors."""
    config = request.app.state.config.auth
    auth = {"enabled": config.enabled}
    if config.enabled:
        auth["provider"] = config.provider
    if config.mode == "scoped":
        auth["accessMode"] = config.mode
    user = request.state.user
    profile = None
    if user:
        picture = request.state.db.execute("SELECT picture FROM users WHERE id=%s", (user["id"],)).fetchone()
        profile = {
            "name": user["name"],
            "email": user["email"],
            "admin": admin(request),
            "prefs": _stored_prefs(user["prefs"]),
            "picture": picture["picture"] if picture else None,
        }
        if user.get("expires_at") and not request.state.token:
            response.headers["X-Session-Expires-At"] = str(user["expires_at"])
    return {"auth": auth, "user": profile}


def _enabled(request):
    config = request.app.state.config.auth
    if not config.enabled:
        fail(404, "not_found")
    return config


@router.put("/api/me/preferences", response_model=Preferences)
def update_prefs(request: Request, body: Preferences):
    """Replace your language, regional number format, date format and currency."""
    _enabled(request)
    prefs = body.model_dump()
    with transaction(request.state.db):
        request.state.db.execute(
            "UPDATE users SET prefs=%s WHERE id=%s", (_compact(prefs), request.state.user["id"])
        )
    return prefs


def _set(response, config, value, *, login=False, ttl=0, legacy=None):
    key = legacy or (config.login_cookie if login else config.cookie_name)
    path = "/auth" if key == "usage_login" else "/"
    site = "None" if login and config.saml else "Lax"
    # Preserve the cookie names, path and SameSite policy of deployed applications.
    response.headers.append(
        "Set-Cookie",
        f"{key}={value}; Path={path}; HttpOnly; SameSite={site}; Max-Age={ttl}"
        + ("; Secure" if config.secure else ""),
    )


def _failure(config, reason, phase="callback", denied=False):
    ref = _reference(config, phase, reason)
    result = "denied" if denied else "failed"
    return RedirectResponse(f"/?login={result}&ref={ref}", status_code=303)


def early_error(request, status):
    config = request.app.state.config.auth
    phase = "start" if request.url.path == "/auth/login" else "callback"
    if status == 429:
        reason = "rate_limited"
    elif status >= 500:
        reason = "sign_in_service_unavailable"
    elif request.url.path == saml.ACS:
        reason = {413: "saml_form_limit", 415: "saml_unsupported_content_type"}.get(status, "saml_form_invalid")
    else:
        reason = "sign_in_request_invalid"
    ref = _reference(config, phase, reason)
    return PlainTextResponse(
        f"Sign-in could not be completed. Reference: {ref}",
        status_code=status,
        headers={"X-Login-Reference": ref, "Cache-Control": "no-store"},
    )


@router.post("/auth/logout", status_code=204)
def logout(request: Request):
    """End the current browser session."""
    config = _enabled(request)
    token = _cookie(request, config.cookie_name)
    if token:
        with transaction(request.state.db, check_auth=False):
            request.state.db.execute("DELETE FROM sessions WHERE token_hash=%s", (session_hash(config, token),))
    response = Response(status_code=204)
    _set(response, config, "")
    return response


def _state_key(config, state):
    return f"saml:{_digest(config.issuer)}:{_digest(state)}" if config.saml else state


@router.get("/auth/login", status_code=302, response_class=RedirectResponse)
def login(request: Request):
    """Start an interactive browser sign-in with the configured provider."""
    config = _enabled(request)
    state = secrets.token_urlsafe(32)
    now = now_ms()
    previous = _cookie(request, config.cookie_name) if request.state.user else None
    try:
        if config.saml:
            if not config.saml.current_keys():
                return _failure(config, "saml_no_current_signing_key", "start")
            ttl = saml.TTL
            nonce, verifier = "_" + secrets.token_hex(24), saml.instant(now / 1000)
            location = saml.authorize(config.saml, nonce, state, verifier)
        else:
            ttl = OIDC_TTL
            nonce, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
            location = oidc.authorize(config, request.app.state.discovery, state, nonce, verifier)
        with transaction(request.state.db, check_auth=False):
            db = request.state.db
            db.execute("DELETE FROM login_states WHERE created_at < %s", (now - ttl * 1000,))
            db.execute(
                """INSERT INTO login_states (state, nonce, verifier, created_at, previous_session_hash)
                         VALUES (%s, %s, %s, %s, %s)""",
                (
                    _state_key(config, state),
                    nonce,
                    verifier,
                    now,
                    session_hash(config, previous) if previous else None,
                ),
            )
    except psycopg.Error, ValueError, AttributeError:
        return _failure(config, "saml_request_failed" if config.saml else "oidc_request_failed", "start")
    response = RedirectResponse(location, status_code=302, headers={"Cache-Control": "no-store"})
    if config.secure and not config.saml:
        _set(response, config, "", legacy="usage_login")
        _set(response, config, "", legacy="usage_session")
    _set(response, config, state, login=True, ttl=ttl)
    return response


def _take(request, config, state, ttl):
    browser_state = _cookie(request, config.login_cookie) or ""
    if (
        not isinstance(state, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]{43}", state)
        or not browser_state.isascii()
        or not secrets.compare_digest(browser_state, state)
    ):
        return None
    with transaction(request.state.db, check_auth=False):
        row = request.state.db.execute(
            "DELETE FROM login_states WHERE state=%s RETURNING *", (_state_key(config, state),)
        ).fetchone()
    now = now_ms()
    if not row or not now - ttl * 1000 < row["created_at"] <= now + CLOCK_SKEW_MS:
        return False
    return row


def _start(request, config, login_record, *, sub, email, name, picture=None):
    if email not in config.allowed_emails:
        return _failure(config, "account_not_allowlisted", "authorization", True)
    db = request.state.db
    token = secrets.token_urlsafe(32)
    previous = _cookie(request, config.cookie_name)
    lifetime = config.session_days * 86400
    aliases = list(issuer_aliases(config))
    with transaction(db, check_auth=False):
        disabled = db.execute(
            """SELECT 1 FROM disabled_accounts d JOIN users u ON u.id=d.user_id
                               WHERE u.issuer=ANY(%s) AND u.sub=%s""",
            (aliases, sub),
        ).fetchone()
        if disabled:
            return _failure(config, "account_disabled", "authorization", True)
        existing = db.execute(
            """SELECT id, issuer FROM users WHERE issuer=ANY(%s) AND sub=%s
               ORDER BY (issuer=%s) DESC, id ASC LIMIT 1""",
            (aliases, sub, config.issuer),
        ).fetchone()
        if existing:
            user_id = existing["id"]
            if existing["issuer"] != config.issuer:
                db.execute(
                    """UPDATE users SET issuer=%s, email=%s, name=%s,
                       picture=COALESCE(%s, picture) WHERE id=%s""",
                    (config.issuer, email, name, picture, user_id),
                )
            else:
                db.execute(
                    """UPDATE users SET email=%s, name=%s,
                       picture=COALESCE(%s, picture) WHERE id=%s""",
                    (email, name, picture, user_id),
                )
        else:
            user_id = db.execute(
                """
                INSERT INTO users (issuer, sub, email, name, picture) VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT(issuer, sub) DO UPDATE SET email=excluded.email, name=excluded.name,
                    picture=COALESCE(excluded.picture, users.picture) RETURNING id
            """,
                (config.issuer, sub, email, name, picture),
            ).fetchone()[0]
        now = now_ms()
        db.execute(
            "DELETE FROM sessions WHERE expires_at<=%s OR token_hash IN (%s, %s)",
            (now, login_record["previous_session_hash"], session_hash(config, previous) if previous else None),
        )
        db.execute(
            "INSERT INTO sessions(token_hash, user_id, expires_at) VALUES (%s, %s, %s)",
            (session_hash(config, token), user_id, now + lifetime * 1000),
        )
    response = RedirectResponse("/", status_code=303 if config.saml else 302)
    _set(response, config, token, ttl=lifetime)
    _set(response, config, "", login=True)
    return response


@router.get(
    "/auth/callback",
    status_code=302,
    response_class=RedirectResponse,
    responses={303: {"description": "Login failed"}},
)
def callback(request: Request, state: str | None = None, code: str | None = None, iss: str | None = None):
    """Complete an OIDC authorization code flow initiated in the same browser."""
    config = _enabled(request)
    if config.saml:
        fail(404, "not_found")
    query = request.query_params
    if len(query.getlist("state")) != 1:
        return _failure(config, "oidc_browser_state_mismatch")
    record = _take(request, config, state, OIDC_TTL)
    if not record:
        return _failure(config, "oidc_browser_state_mismatch" if record is None else "oidc_state_expired_or_used")
    if "error" in query or len(query.getlist("code")) != 1 or not code:
        return _failure(config, "oidc_provider_rejected")
    discovery = request.app.state.discovery
    if ("iss" in query or discovery.get("authorization_response_iss_parameter_supported")) and (
        len(query.getlist("iss")) != 1 or iss != config.issuer
    ):
        return _failure(config, "oidc_token_claim_mismatch")
    try:
        claims = oidc.exchange(config, discovery, code, record)
    except oidc.LoginError as error:
        return _failure(config, str(error))
    except oidc.PROVIDER_ERRORS:
        return _failure(config, "oidc_token_exchange_or_validation_failed")
    if claims.get("email_verified") is not True:
        return _failure(config, "oidc_email_unverified", "authorization", True)
    if config.provider == "google-workspace" and claims.get("hd") != config.workspace_domain:
        return _failure(config, "oidc_workspace_mismatch", "authorization", True)
    email = claims["email"].lower() if isinstance(claims.get("email"), str) else ""
    if email not in config.allowed_emails:
        return _failure(config, "account_not_allowlisted", "authorization", True)
    name = claims.get("name") or claims.get("preferred_username")
    if not isinstance(name, str) or re.search(r"[\x00-\x1f\ud800-\udfff]", name):
        name = email
    return _start(
        request,
        config,
        record,
        sub=claims["sub"],
        email=email,
        name=name.strip()[:100] or email,
        picture=oidc.picture(config, claims.get("picture")),
    )


@router.get(
    "/auth/saml/metadata",
    response_class=Response,
    responses={200: {"content": {"application/samlmetadata+xml": {}}}},
)
def metadata(request: Request):
    """Download service provider metadata for Google Workspace."""
    config = _enabled(request)
    if not config.saml:
        fail(404, "not_found")
    return Response(saml.metadata(config.saml), media_type="application/samlmetadata+xml")


@router.post(
    saml.ACS,
    response_class=RedirectResponse,
    status_code=303,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/x-www-form-urlencoded": {
                    "schema": {
                        "type": "object",
                        "required": ["RelayState", "SAMLResponse"],
                        "properties": {
                            "RelayState": {"type": "string", "writeOnly": True},
                            "SAMLResponse": {"type": "string", "writeOnly": True},
                        },
                    }
                }
            },
        }
    },
)
async def saml_callback(request: Request):
    """Complete a Google Workspace sign-in using its signed SAML response."""
    config = _enabled(request)
    if not config.saml or request.url.query:
        fail(404, "not_found")
    if (
        request.headers.get("content-type", "").split(";")[0].strip().lower()
        != "application/x-www-form-urlencoded"
        or request.headers.get("content-encoding", "identity") != "identity"
    ):
        return early_error(request, 415)
    body = await request.body()
    if len(body) > saml.MAX_BYTES or body.count(b"&") >= 2:
        return early_error(request, 413)
    try:
        fields = parse_qs(
            body.decode("utf-8"), keep_blank_values=True, max_num_fields=2, strict_parsing=True, errors="strict"
        )
    except ValueError:
        return early_error(request, 400)
    if set(fields) != {"RelayState", "SAMLResponse"}:
        return _failure(config, "saml_browser_state_mismatch")
    return await run_in_threadpool(
        _finish_saml, request, config, fields["RelayState"][0], fields["SAMLResponse"][0]
    )


def _finish_saml(request, config, state, response):
    record = _take(request, config, state, saml.TTL)
    if not record:
        return _failure(config, "saml_browser_state_mismatch" if record is None else "saml_state_expired_or_used")
    try:
        email = saml.email(config.saml, response, record["nonce"])
    except saml.InvalidResponse as error:
        result = _failure(config, str(error))
    except ValueError, TypeError, KeyError, OverflowError, AttributeError:
        result = _failure(config, "saml_assertion_validation_failed")
    else:
        result = _start(request, config, record, sub=email, email=email, name=email)
        if result.headers.get("location") == "/":
            return result
    _set(result, config, "", login=True)
    return result
