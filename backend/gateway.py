"""Request guards shared by the browser and API. All limits apply before parsing."""

import asyncio
import hmac
import ipaddress
import json
import logging
import re
import time
from collections import OrderedDict
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
from fastapi import Request
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse

from . import auth, tokens
from .core import ApiError, check_generation, fail, generation, require_access, require_admin
from .db import connect

logger = logging.getLogger(__name__)
LOCAL = {"localhost", "127.0.0.1", "::1"}
AUTH_ROUTES = {"/auth/login", "/auth/callback", "/auth/saml/callback"}
RECOVERY = {
    "/api/backup": "export",
    "/api/backup/recovery": "recovery",
    "/api/restore": "replace",
    "/api/restore/preview": "preview",
    "/api/water-migration": "water_migration",
}
CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'"


def problem(exc):
    return JSONResponse(
        {"error": exc.code, **({"params": exc.params} if exc.params else {})},
        status_code=exc.status,
        headers={"WWW-Authenticate": "Bearer"} if exc.status == 401 else None,
    )


def _client(request, config):
    raw = request.client.host if request.client else "unknown"
    if not config.trusted_proxy_cidrs:
        return raw
    try:
        current = ipaddress.ip_address(raw)
        forwarded = ",".join(request.headers.getlist("x-forwarded-for"))
        if not forwarded:
            return raw
        for part in reversed(forwarded.split(",")):
            if not any(current in network for network in config.trusted_proxy_cidrs):
                break
            current = ipaddress.ip_address(part.strip())
        return str(current)
    except ValueError:
        return raw


def _size(path, method, config):
    if method == "POST" and path in {"/api/restore", "/api/restore/preview"}:
        return config.backup_limit
    if method == "PUT" and re.fullmatch(r"/api/meters/[0-9]{1,16}/contract-document", path):
        return min(2 * 1024 * 1024, config.backup_limit // 2)
    if method == "POST" and re.fullmatch(r"/api/meters/[0-9]{1,16}/documents", path):
        return min(2 * 1024**2, config.backup_limit // 2) + 8192
    if "/readings/import" in path:
        return 512 * 1024
    if path == "/api/water-migration":
        return 96 * 1024
    if path == "/auth/saml/callback":
        return 256 * 1024
    return 100 * 1024


def _bucket(path, method):
    if path in AUTH_ROUTES:
        return path, 30, 60
    if path.startswith("/api/me/tokens") and method == "POST":
        return "tokens", 10, 60
    if path.startswith("/api/admin/storage") and method != "GET":
        return "storage", 30, 60
    if path.startswith("/api/restore"):
        return "restore", 30, 900
    if path == "/api/water-migration":
        return "water", 20, 60
    if path in RECOVERY:
        return "backup", 30, 60
    if path.endswith("/ocr") and method == "POST":
        return "ocr", 6, 60
    if method == "GET" and path.startswith("/api/documents/") and path.endswith("/file"):
        return "document-download", 30, 60
    if method == "POST" and path.endswith(("/documents", "/store")):
        return "document-upload", 12, 60
    if path.endswith("/contract-document") and method == "PUT":
        return "upload", 12, 60
    if path.endswith(".csv"):
        return "csv-export", 10, 60
    if "/readings/import" in path:
        return "csv", 20, 60
    return "general", 600, 60


def _origin(request, config):
    path = request.scope["path"]
    if request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    if path == "/auth/saml/callback" and config.auth.saml and request.method == "POST":
        if request.scope["raw_path"] != b"/auth/saml/callback" or request.scope["query_string"]:
            fail(403, "auth.origin")
        return
    if request.headers.get("sec-fetch-site") == "cross-site":
        fail(403, "auth.origin")
    origin = request.headers.get("origin")
    if origin is not None:
        expected = config.auth.origin or f"{request.url.scheme}://{request.headers['host']}"
        if origin != expected:
            fail(403, "auth.origin")
    elif config.auth.enabled and "authorization" not in request.headers:
        fail(403, "auth.origin")


def _identify(request, config):
    db = request.state.db = connect(config.database_url)
    db.request = request
    request.state.token = None
    request.state.user = None
    path = request.scope["path"]
    if path.startswith("/api/") and request.method in {"GET", "HEAD"}:
        # Authorization and every selected row must belong to the same ledger generation.
        if "authorization" in request.headers:
            tokens.authenticate(request)
        db.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    if "authorization" in request.headers:
        request.state.user = tokens.authenticate(request, touch=request.method not in {"GET", "HEAD"})
    else:
        request.state.user = auth.load_user(request)
    if path.startswith("/api/") and path != "/api/session" and config.auth.enabled and not request.state.user:
        fail(401, "auth.required")
    check_generation(request)
    request.state.generation = generation(db)


def _check_upload(request, config):
    """Check permissions before buffering a large upload. Release the connection while waiting for bytes."""
    try:
        _identify(request, config)
        path = request.scope["path"]
        if path.endswith(("/contract-document", "/documents")):
            require_access(request, "meter", int(path.split("/")[3]), "manager")
        else:
            require_admin(request)
    finally:
        db = getattr(request.state, "db", None)
        if db is not None:
            db.request = None
            db.close()
            request.state.db = None


def _shared_limit(request, dsn):
    """Count API and sign-in requests on the primary before reading the body, across all replicas."""
    bucket, limit, seconds = _bucket(request.scope["path"], request.method)
    key = hmac.digest(
        request.app.state.review_key, json.dumps(["limit", request.state.client_ip, bucket]).encode(), "sha256"
    )
    with connect(dsn) as db:
        count, retry = db.execute(
            """INSERT INTO request_limits VALUES (%s,1,now()+make_interval(secs=>%s))
               ON CONFLICT (key) DO UPDATE SET
                 attempts=CASE WHEN request_limits.expires_at<=now() THEN 1
                               ELSE LEAST(request_limits.attempts+1,%s) END,
                 expires_at=CASE WHEN request_limits.expires_at<=now() THEN excluded.expires_at
                                 ELSE request_limits.expires_at END
               RETURNING attempts, CEIL(EXTRACT(epoch FROM expires_at-now()))::integer""",
            (key, seconds, limit + 1),
        ).fetchone()
    request.state.retry = max(1, retry)
    request.state.rate = f'"{bucket}";r={max(0, limit - count)};t={request.state.retry}'
    if count > limit:
        fail(429, "rate.limit")


class Gateway:
    def __init__(self, app, config):
        self.app = app
        self.config = config
        self.limits = OrderedDict()
        self.large = 0

    def _limit(self, request):
        bucket, limit, seconds = _bucket(request.scope["path"], request.method)
        key = (request.state.client_ip, bucket)
        now = time.monotonic()
        count, until = self.limits.get(key, (0, now + seconds))
        if now >= until:
            count, until = 0, now + seconds
        remain = max(0, limit - count - 1)
        request.state.retry = max(1, int(until - now + 0.99))
        request.state.rate = f'"{bucket}";r={remain};t={request.state.retry}'
        self.limits[key] = (count + 1, until)
        self.limits.move_to_end(key)
        if len(self.limits) > 8192:
            self.limits.popitem(last=False)
        if count >= limit:
            fail(429, "rate.limit")

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        request = Request(scope, receive)
        path = scope["path"]
        config = self.config
        api = path.startswith(("/api/", "/auth/"))
        rid = uuid4().hex
        started = False
        large = False

        async def guarded(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                headers = MutableHeaders(scope=message)
                headers.setdefault("Content-Security-Policy", CSP)
                headers["X-Request-ID"] = rid
                headers["X-Content-Type-Options"] = "nosniff"
                headers["X-Frame-Options"] = "DENY"
                headers["Referrer-Policy"] = "no-referrer"
                headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
                if scope.get("scheme") == "https":
                    headers["Strict-Transport-Security"] = "max-age=31536000"
                status = message["status"]
                if hasattr(request.state, "rate"):
                    headers["RateLimit"] = request.state.rate
                    if status == 429:
                        headers["Retry-After"] = str(request.state.retry)
                if api:
                    headers["Cache-Control"] = "private, no-store"
                if hasattr(request.state, "generation") and path.startswith("/api/"):
                    headers["X-Data-Generation"] = request.state.generation
                token = getattr(request.state, "token", None)
                if path in RECOVERY or token or status >= 400:
                    log = logger.warning if status >= 400 else logger.info
                    route = getattr(scope.get("route"), "path", "unknown")
                    log(
                        json.dumps(
                            {
                                "event": "backup.operation" if path in RECOVERY else "api.request",
                                "operation": RECOVERY.get(path, route),
                                "method": request.method,
                                "status": status,
                                "tokenId": token["id"] if token else None,
                                "requestId": rid,
                                "at": int(time.time() * 1000),
                            }
                        )
                    )
            await send(message)

        try:
            for name in (
                "host",
                "content-length",
                "content-type",
                "authorization",
                "content-encoding",
                "sec-fetch-site",
                "time-zone",
                "origin",
                "x-data-generation",
                "x-restore-preview",
            ):
                if len(request.headers.getlist(name)) > 1:
                    fail(400, "request.invalid")
            host = request.headers.get("host", "")
            if not host or re.search(r"[\s\\/@?#,]", host):
                fail(403, "host.forbidden")
            try:
                parsed = urlsplit("http://" + host)
                if not parsed.hostname or parsed.hostname not in config.allowed_hosts | LOCAL or parsed.port == 0:
                    fail(403, "host.forbidden")
            except ValueError:
                fail(403, "host.forbidden")
            request.state.client_ip = _client(request, config)
            self._limit(request)
            if not api:
                return await self.app(scope, receive, guarded)
            if config.web_ha:
                await run_in_threadpool(_shared_limit, request, config.database_url)
            _origin(request, config)
            if request.headers.get("content-encoding", "identity").lower() != "identity":
                fail(415, "request.invalid")
            maximum = _size(path, request.method, config)
            length = request.headers.get("content-length", "0")
            if not length.isascii() or not length.isdigit() or len(length) > 10:
                fail(400, "request.invalid")
            if int(length) > maximum:
                fail(413, "request.invalid")
            if (
                config.auth.enabled
                and path.startswith("/api/")
                and path != "/api/session"
                and ("authorization" not in request.headers and config.auth.cookie_name not in request.cookies)
            ):
                fail(401, "auth.required")
            if maximum > 1024 * 1024:
                if config.auth.enabled:
                    await run_in_threadpool(_check_upload, request, config)
                exclusive = path in {"/api/restore", "/api/restore/preview"}
                if self.large >= 3 or (exclusive and self.large):
                    fail(429, "restore.busy")
                self.large += 1
                large = True
            body = bytearray()
            async with asyncio.timeout(60):
                async for data in request.stream():
                    if len(body) + len(data) > maximum:
                        fail(413, "request.invalid")
                    body.extend(data)
            if body and path.startswith("/api/"):
                media = request.headers.get("content-type", "").split(";")[0].strip().lower()
                pdf = path.endswith("/contract-document") and request.method == "PUT"
                upload = request.method == "POST" and path.endswith("/documents")
                expected = "multipart/form-data" if upload else "application/pdf" if pdf else "application/json"
                if media != expected:
                    fail(415, "contractDocument.invalid" if pdf else "request.invalid")
            await run_in_threadpool(_identify, request, config)
            content = bytes(body)
            del body
            consumed = False

            async def replay():
                nonlocal consumed
                if consumed:
                    return await receive()
                consumed = True
                return {"type": "http.request", "body": content, "more_body": False}

            await self.app(scope, replay, guarded)
        except ClientDisconnect:
            return
        except Exception as exc:
            if started:
                raise
            if isinstance(exc, ApiError):
                response = problem(exc)
            elif isinstance(exc, TimeoutError):
                response = problem(ApiError(408, "request.invalid"))
            elif isinstance(exc, psycopg.OperationalError):
                response = problem(ApiError(503, "server.busy"))
            else:
                logger.error(
                    json.dumps({"event": "request.failed", "requestId": rid, "category": type(exc).__name__})
                )
                response = problem(ApiError(500, "server.error"))
            if path in AUTH_ROUTES and config.auth.enabled:
                response = auth.early_error(request, response.status_code)
            await response(scope, receive, guarded)
        finally:
            if large:
                self.large -= 1
            db = getattr(request.state, "db", None)
            if db is not None:
                db.request = None
                await run_in_threadpool(db.close)
