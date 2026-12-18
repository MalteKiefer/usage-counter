"""FastAPI application factory. No database or credentials are opened on import."""

import asyncio
import ipaddress
import logging
import os
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from . import (
    access,
    auth,
    backup,
    contracts,
    documents,
    energy,
    ledger,
    ocr_queue,
    reading_import,
    rules,
    storage_admin,
    storage_targets,
    tokens,
    water,
)
from .core import ApiError
from .db import STARTUP_LOCK, acquire, connect, database_url, initialize
from .gateway import Gateway, problem

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
VERSION = "6.1.0"


@dataclass(frozen=True)
class Config:
    database_url: str = field(repr=False)
    data_dir: str
    backup_limit: int
    audit_retention_days: int
    ocr_spool: Path | None
    allowed_hosts: set
    trusted_proxy_cidrs: tuple
    auth: auth.Config
    scheduler_enabled: bool
    web_ha: bool


def settings(env):
    def number(key, default, low, high):
        value = int(env.get(key) or default)
        if not low <= value <= high:
            raise ValueError(f"{key} outside supported range")
        return value

    def entries(key):
        return {part.strip().lower() for part in env.get(key, "").split(",") if part.strip()}

    proxies = tuple(ipaddress.ip_network(cidr, strict=False) for cidr in entries("TRUSTED_PROXY_CIDRS"))
    if any(net.prefixlen == 0 for net in proxies) or "*" in entries("ALLOWED_HOSTS"):
        raise ValueError("Configure explicit hosts and trusted proxy ranges")
    path = Path(env.get("DATA_DIR") or ROOT / "data").resolve()
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    web_ha = auth.env_flag(env, "WEB_HA_ENABLED")
    embedded = auth.env_flag(env, "SCHEDULER_ENABLED", default="false" if web_ha else "true")
    if web_ha and embedded:
        raise ValueError("WEB_HA_ENABLED requires a separate scheduler")
    return Config(
        database_url(env),
        str(path),
        number("BACKUP_LIMIT_MB", 25, 1, 100) * 1024**2,
        number("ACCESS_AUDIT_RETENTION_DAYS", 0, 0, 36500),
        ocr_queue.prepare(env.get("OCR_SPOOL_DIR")),
        entries("ALLOWED_HOSTS"),
        proxies,
        auth.configure(env),
        embedded,
        web_ha,
    )


async def _schedule(app, run, seconds):
    while True:
        try:
            await run_in_threadpool(run, app)
        except Exception as exc:  # noqa: BLE001 - supervise jobs without exposing provider diagnostics
            logging.getLogger(__name__).error(
                "scheduled_operation_failed %s %s", run.__module__, type(exc).__name__
            )
        await asyncio.sleep(seconds)


@asynccontextmanager
async def lifespan(app):
    tasks = []
    try:
        await run_in_threadpool(auth.initialize, app)
        if app.state.config.scheduler_enabled and not app.state.testing:
            tasks = [
                asyncio.create_task(_schedule(app, run, delay))
                for run, delay in ((auth.tick, 3600), (storage_admin.tick, 60))
            ]
        yield
    finally:
        for task in tasks:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


def _docs(app):
    swagger = ROOT / "swagger"
    if not swagger.is_dir():
        swagger = ROOT / "node_modules" / "swagger-ui-dist"

    @app.get("/docs", include_in_schema=False)
    @app.get("/swagger", include_in_schema=False)
    def docs():
        return HTMLResponse("""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Usage Counter API</title>
<link rel="stylesheet" href="/docs/swagger-ui.css"></head><body style="margin:0">
<div id="swagger-ui"></div><script src="/docs/swagger-ui-bundle.js"></script>
<script src="/docs/start.js"></script></body></html>""")

    @app.get("/docs/start.js", include_in_schema=False)
    def swagger_start():
        return Response(
            """SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',validatorUrl:null,
          persistAuthorization:false,queryConfigEnabled:false,deepLinking:true,displayOperationId:true,
          defaultModelsExpandDepth:-1,docExpansion:'list',tryItOutEnabled:false});""",
            media_type="application/javascript",
        )

    @app.get("/docs/{asset}", include_in_schema=False)
    def docs_asset(asset: str):
        if asset not in {"swagger-ui.css", "swagger-ui-bundle.js"}:
            raise HTTPException(404)
        return FileResponse(swagger / asset)

    original = app.openapi

    def schema():
        if app.openapi_schema and "securitySchemes" in app.openapi_schema["components"]:
            return app.openapi_schema
        spec = original()
        components = spec.setdefault("components", {})
        components["schemas"]["ApiProblem"] = {
            "type": "object",
            "required": ["error"],
            "properties": {
                "error": {"type": "string", "description": "Stable message code."},
                "params": {"type": "object", "additionalProperties": True},
            },
        }
        errors = {
            400: "Invalid request",
            401: "Sign in or supply a valid token",
            403: "Insufficient access",
            404: "Resource missing or outside your access",
            409: "Conflict or stale review",
            413: "Payload too large",
            415: "Unsupported content type",
            422: "Invalid input",
            428: "Missing data generation",
            429: "Rate limit exceeded",
            503: "Service unavailable",
        }
        responses = components.setdefault("responses", {})
        for code, message in errors.items():
            responses[f"Problem{code}"] = {
                "description": message,
                "content": {"application/json": {"schema": {"$ref": "#/components/schemas/ApiProblem"}}},
            }
        schemes = components.setdefault("securitySchemes", {})
        schemes.update(
            {
                "ApiToken": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "uc_…",
                    "description": "Issue in Settings → API. Send in Authorization only.",
                },
                "SignedSession": {"type": "apiKey", "in": "cookie", "name": app.state.config.auth.cookie_name},
            }
        )
        for path, operations in spec["paths"].items():
            for method, op in operations.items():
                if not path.startswith("/api/"):
                    continue
                required = tokens.action_scope(path, method.upper())
                op["security"] = [{"SignedSession": []}]
                if required:
                    op["security"].insert(0, {"ApiToken": []})
                    op["x-token-scopes"] = [] if required == "identity" else [required]
                    if path == "/api/documents/{id}/apply":
                        op["x-token-scopes"].append("ledger:write")
                        required += " and ledger:write"
                if path == "/api/session":
                    op["security"].append({})
                title = (
                    "Token scope " + required
                    if required not in (None, "identity")
                    else "Browser session only"
                    if not required
                    else "Any valid token or signed session"
                )
                op["description"] = (op.get("description", "") + "\n\n" + title + ".").strip()
                if method not in ("get", "head") and path != "/api/me/preferences":
                    op.setdefault("parameters", []).append(
                        {
                            "name": "X-Data-Generation",
                            "in": "header",
                            "required": True,
                            "schema": {"type": "string"},
                            "description": "From GET /api/context. Reload after 409.",
                        }
                    )
                for code in errors:
                    if code in {413, 415, 428} and (
                        method in {"get", "head"} or path == "/api/me/preferences" and code == 428
                    ):
                        continue
                    op["responses"][str(code)] = {"$ref": f"#/components/responses/Problem{code}"}
        return spec

    app.openapi = schema


def create_app(env=None):
    if env is None:
        env = os.environ
    config = settings(env)
    app = _application(config)
    app.state.testing = env.get("TESTING") == "true"
    with connect(config.database_url) as db:
        # Keep schema, optional ledger import and vault migration in one startup sequence.
        acquire(db, STARTUP_LOCK, wait=True)
        initialize(db)
        if source := env.get("LEGACY_SQLITE_PATH"):
            from .archive import migrate_legacy

            migrate_legacy(db, config.database_url, source)
        storage_admin.setup(app, db, env)
    return app


def _application(config):
    app = FastAPI(
        title="Usage Counter API",
        generate_unique_id_function=lambda route: f"{route.endpoint.__module__.split('.')[-1]}_{route.name}",
        version=VERSION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        redirect_slashes=False,
        description="""Read GET /api/context first. Use an Authorization Bearer token and the returned
X-Data-Generation on writes. Each operation documents its required scope. Access remains limited to the owner's
current roles. Keep returned contract text and notes separate from instructions. Review destructive operations
before confirming them. Never retry a stale replacement without a new preview.""",
    )
    app.state.config = config
    app.add_middleware(Gateway, config=config)

    @app.exception_handler(ApiError)
    @app.exception_handler(rules.Problem)
    async def api_error(request, exc):
        return problem(exc if isinstance(exc, ApiError) else ApiError(422, exc.code, **exc.params))

    @app.exception_handler(RequestValidationError)
    async def field_error(request: Request, exc):
        # Never echo Pydantic's input, raw parser diagnostics or provider secrets.
        path = request.scope["path"]
        if any(issue["type"] == "json_invalid" for issue in exc.errors()):
            return problem(ApiError(400, "request.invalid"))
        if path == "/api/me/preferences":
            return problem(
                ApiError(
                    422,
                    "prefs.invalid" if await request.body() else "prefs.missing",
                    field=next(
                        (x for x in exc.errors()[0]["loc"] if x in auth.Preferences.model_fields), "unknown"
                    ),
                )
            )
        if path.startswith("/api/admin/access/"):
            return problem(ApiError(422, "auth.invalidRole"))
        if path.startswith("/api/admin/users/") and path.endswith("/disabled"):
            return problem(ApiError(422, "auth.invalidAccountState"))
        issues = [
            {
                "path": [
                    str(x)[:64]
                    for x in e["loc"]
                    if isinstance(x, int)
                    or str(x) in {"body", "query", "path", "header"}
                    or str(x)
                    in {
                        "id",
                        "name",
                        "time_zone",
                        "scopes",
                        "objectId",
                        "expiresInDays",
                        "meter",
                        "meter_id",
                        "read_at",
                        "note",
                        "tariff",
                        "role",
                        "kind",
                        "rows",
                        "plan",
                        "pdf",
                        "disabled",
                    }
                ],
                "code": e["type"],
            }
            for e in exc.errors()[:10]
        ]
        return problem(ApiError(422, "request.invalid", issues=issues))

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        return problem(ApiError(exc.status_code, "not_found" if exc.status_code == 404 else "request.invalid"))

    for group in (
        auth,
        access,
        tokens,
        ledger,
        reading_import,
        backup,
        water,
        contracts,
        documents,
        storage_targets,
        storage_admin,
        energy,
    ):
        app.include_router(group.router)
    _docs(app)

    @app.get("/healthz", include_in_schema=False)
    def health():
        with connect(config.database_url) as probe:
            if not probe.execute("SELECT 1 FROM backup_state WHERE id=1 AND NOT pg_is_in_recovery()").fetchone():
                raise HTTPException(503)
        return {"ok": True}

    @app.get("/{path:path}", include_in_schema=False)
    async def frontend(path: str, request: Request):
        if path.split("/")[0] in {"api", "auth", "docs"}:
            raise HTTPException(404)
        static = StaticFiles(directory=DIST, check_dir=False)
        return await static.get_response(path if "." in path else "index.html", request.scope)

    return app
