"""Personal API keys never outlive their owner's access."""

import json
import re
import secrets
from hashlib import sha256

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.routing import compile_path

from .core import admin, audit, fail, generation, now_ms, require_access, transaction
from .rules import ID

router = APIRouter(prefix="/api", tags=["API access"])
USER_SCOPES = ("ledger:read", "ledger:write", "documents:read", "documents:write", "preferences:write")
ADMIN_SCOPES = (
    "storage:read",
    "storage:manage",
    "backups:read",
    "backups:run",
    "backups:manage",
    "backups:restore",
    "access:manage",
)
GLOBAL_SCOPES = (*ADMIN_SCOPES, "preferences:write")
KEY = re.compile(r"Bearer (uc_[a-zA-Z0-9_-]{43})", re.IGNORECASE)


# Only explicitly reviewed methods and routes may be delegated. The same table
# describes Bearer permissions in OpenAPI and authenticates before body parsing.
OPERATIONS = {
    "/api/session": {"GET": "identity"},
    "/api/me/preferences": {"PUT": "preferences:write"},
    "/api/admin/access": {"GET": "access:manage"},
    "/api/admin/access/{object_id}/{user_id}": {"PUT": "access:manage", "DELETE": "access:manage"},
    "/api/admin/users/{user_id}/revoke-sessions": {"POST": "access:manage"},
    "/api/admin/users/{user_id}/disabled": {"PUT": "access:manage"},
    "/api/context": {"GET": "identity"},
    "/api/objects": {"GET": "ledger:read", "POST": "ledger:write"},
    "/api/objects/{id}": {"PUT": "ledger:write", "DELETE": "ledger:write"},
    "/api/objects/{id}/meters": {"GET": "ledger:read", "POST": "ledger:write"},
    "/api/meters/{id}": {"PUT": "ledger:write", "DELETE": "ledger:write"},
    "/api/meters/{id}/gas-tariff": {"PUT": "ledger:write"},
    "/api/meters/{id}/utility-tariff": {"PUT": "ledger:write"},
    "/api/objects/{id}/readings": {"GET": "ledger:read"},
    "/api/readings": {"POST": "ledger:write"},
    "/api/readings/{id}": {"PUT": "ledger:write", "DELETE": "ledger:write"},
    "/api/objects/{id}/tank-levels": {"GET": "ledger:read"},
    "/api/meters/{id}/tank-levels": {"POST": "ledger:write"},
    "/api/tank-levels/{id}": {"DELETE": "ledger:write"},
    "/api/objects/{id}/refills": {"GET": "ledger:read"},
    "/api/meters/{id}/refills": {"POST": "ledger:write"},
    "/api/refills/{id}": {"DELETE": "ledger:write"},
    "/api/objects/{id}/readings/import/preview": {"POST": "ledger:write"},
    "/api/objects/{id}/readings/import": {"POST": "ledger:write"},
    "/api/objects/{id}/readings.csv": {"GET": "ledger:read"},
    "/api/backup": {"GET": "backups:read"},
    "/api/backup/recovery": {"GET": "backups:read"},
    "/api/restore/preview": {"POST": "backups:restore"},
    "/api/restore": {"POST": "backups:restore"},
    "/api/admin/storage": {"GET": "storage:read", "POST": "storage:manage"},
    "/api/admin/storage/{id}": {"PUT": "storage:manage", "DELETE": "storage:manage"},
    "/api/admin/storage/{id}/test": {"POST": "storage:manage"},
    "/api/admin/storage/accounts": {"POST": "storage:manage"},
    "/api/admin/storage/accounts/{account_id}": {"PUT": "storage:manage", "DELETE": "storage:manage"},
    "/api/admin/storage/accounts/{account_id}/test": {"POST": "storage:manage"},
    "/api/admin/storage/accounts/{account_id}/buckets": {"GET": "storage:read"},
    "/api/admin/storage/buckets": {"POST": "storage:manage"},
    "/api/admin/storage/buckets/{bucket_id}": {"PUT": "storage:manage", "DELETE": "storage:manage"},
    "/api/admin/storage/buckets/{bucket_id}/test": {"POST": "storage:manage"},
    "/api/admin/storage/jobs": {"GET": "backups:read", "POST": "backups:manage"},
    "/api/admin/storage/jobs/{job_id}": {"PUT": "backups:manage", "DELETE": "backups:manage"},
    "/api/admin/storage/jobs/{job_id}/init": {"POST": "backups:manage"},
    "/api/admin/storage/jobs/{job_id}/test": {"POST": "backups:run"},
    "/api/admin/storage/jobs/{job_id}/check": {"POST": "backups:run"},
    "/api/admin/storage/jobs/{job_id}/backup": {"POST": "backups:run"},
    "/api/admin/storage/jobs/{job_id}/list": {"POST": "backups:run"},
    "/api/admin/storage/jobs/{job_id}/restore": {"POST": "backups:restore"},
    "/api/admin/storage/jobs/{job_id}/prune-preview": {"POST": "backups:manage"},
    "/api/admin/storage/jobs/{job_id}/prune": {"POST": "backups:manage"},
    "/api/water-migration": {"GET": "backups:read", "POST": "backups:restore"},
    "/api/meters/{id}/contract-document/status": {"GET": "documents:read"},
    "/api/meters/{id}/contract-document": {
        "GET": "documents:read",
        "HEAD": "documents:read",
        "PUT": "documents:write",
        "DELETE": "documents:write",
    },
    "/api/meters/{id}/contract-document/ocr": {"GET": "documents:read", "POST": "documents:write"},
    "/api/meters/{id}/documents": {"GET": "documents:read", "POST": "documents:write"},
    "/api/documents/{id}/file": {"GET": "documents:read"},
    "/api/documents/{id}/ocr": {"GET": "documents:read", "POST": "documents:write"},
    "/api/documents/{id}/store": {"POST": "documents:write"},
    "/api/documents/{id}/apply": {"POST": "documents:write"},
    "/api/energy-prices": {"GET": "ledger:read"},
    "/api/admin/users/{user_id}/revoke-tokens": {"POST": "access:manage"},
}
_TEMPLATES = [(compile_path(path)[0], methods) for path, methods in OPERATIONS.items() if "{" in path]


def action_scope(path, method):
    if path in OPERATIONS:
        return OPERATIONS[path].get(method)
    for pattern, methods in _TEMPLATES:
        if method in methods and pattern.fullmatch(path):
            return methods[method]
    return None


def identity(config, user):
    return json.dumps(
        [
            config.provider,
            config.issuer,
            config.client_id,
            config.workspace_domain,
            user["issuer"],
            user["sub"],
            user["email"].lower(),
        ]
    )


def authenticate(request, touch=True):
    match = KEY.fullmatch(request.headers.get("authorization", ""))
    auth = request.app.state.config.auth
    if not match or not auth.enabled:
        fail(401, "auth.required")
    db = request.state.db
    at = now_ms()
    row = db.execute(
        """SELECT * FROM api_tokens WHERE digest=%s AND revoked_at IS NULL AND expires_at>%s""",
        (sha256(match[1].encode()).digest(), at),
    ).fetchone()
    if not row:
        fail(401, "auth.required")
    user = db.execute(
        """SELECT u.* FROM users u LEFT JOIN disabled_accounts d ON d.user_id=u.id
                       WHERE u.id=%s AND d.user_id IS NULL""",
        (row["user_id"],),
    ).fetchone()
    if (
        not user
        or user["email"].lower() not in auth.allowed_emails
        or identity(auth, user) != row["issued_to"]
        or (row["object_id"] and generation(db) != row["generation"])
    ):
        fail(401, "auth.required")
    path = request.scope["path"]
    required = action_scope(path, request.method)
    scopes = json.loads(row["scopes"])
    if required != "identity" and (not required or required not in scopes):
        fail(403, "token.forbidden", scope=required or "session")
    if path.startswith("/api/documents/") and path.endswith("/apply") and "ledger:write" not in scopes:
        fail(403, "token.forbidden", scope="ledger:write")
    if row["object_id"] and (
        required in GLOBAL_SCOPES
        or path == "/api/objects"
        and request.method == "POST"
        or request.method == "DELETE"
        and re.fullmatch(r"/api/objects/[^/]+", path)
    ):
        fail(403, "token.forbidden")
    if required in ADMIN_SCOPES and user["email"].lower() not in auth.admin_emails:
        fail(403, "token.forbidden")
    if touch and (row["last_used_at"] is None or row["last_used_at"] < at - 60_000):
        db.execute("UPDATE api_tokens SET last_used_at=%s WHERE id=%s", (at, row["id"]))
    request.state.token = {"id": row["id"], "scopes": scopes, "object_id": row["object_id"]}
    return {**dict(user), "expires_at": row["expires_at"]}


class TokenSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")
    scopes: list[str] = Field(
        min_length=1,
        max_length=len(USER_SCOPES) + len(ADMIN_SCOPES),
        json_schema_extra={
            "uniqueItems": True,
            "items": {"type": "string", "enum": list(USER_SCOPES + ADMIN_SCOPES)},
        },
    )
    expiresInDays: int = Field(ge=1, le=365, default=30)
    objectId: int | None = Field(default=None, ge=1, le=9007199254740991)


class TokenInfo(BaseModel):
    id: int
    name: str
    prefix: str
    scopes: list[str]
    objectId: int | None
    createdAt: int
    expiresAt: int
    lastUsedAt: int | None
    revokedAt: int | None


class TokenList(BaseModel):
    availableScopes: list[str]
    tokens: list[TokenInfo]


class CreatedToken(BaseModel):
    token: str = Field(description="Shown only once. Send as an Authorization Bearer header.")
    details: TokenInfo


class Context(BaseModel):
    generation: str
    scopes: list[str]
    objectId: int | None
    authentication: str
    expiresAt: int | None


def available(request):
    named = request.app.state.config.auth.admin_emails and admin(request)
    return list(USER_SCOPES + (ADMIN_SCOPES if named else ()))


@router.get("/context", response_model=Context)
def get_context(request: Request):
    """Discover effective scopes and the required X-Data-Generation value before a write."""
    token = request.state.token
    scopes = available(request)
    if token:
        scopes = [s for s in scopes if s in token["scopes"]]
    return {
        "generation": generation(request.state.db),
        "scopes": scopes,
        "objectId": token["object_id"] if token else None,
        "authentication": "bearer" if token else "session" if request.state.user else "local",
        "expiresAt": (request.state.user or {}).get("expires_at"),
    }


def owner(request):
    if request.state.token or not request.state.user:
        fail(403, "token.session")
    return request.state.user["id"]


def details(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "prefix": row["prefix"],
        "scopes": json.loads(row["scopes"]),
        "objectId": row["object_id"],
        "createdAt": row["created_at"],
        "expiresAt": row["expires_at"],
        "lastUsedAt": row["last_used_at"],
        "revokedAt": row["revoked_at"],
    }


@router.get("/me/tokens", response_model=TokenList)
def list_tokens(request: Request):
    """List your active and recently retired tokens. Interactive sign in required."""
    rows = request.state.db.execute(
        """SELECT * FROM api_tokens WHERE user_id=%s
        ORDER BY (revoked_at IS NULL AND expires_at>%s) DESC, id DESC LIMIT 100""",
        (owner(request), now_ms()),
    )
    return {"availableScopes": available(request), "tokens": [details(row) for row in rows]}


@router.post("/me/tokens", status_code=201, response_model=CreatedToken)
def create_token(request: Request, body: TokenSpec):
    """Issue a personal token. Only a signed in user can grant their own permissions."""
    user_id = owner(request)
    db = request.state.db
    with transaction(db):
        if len(set(body.scopes)) != len(body.scopes) or not set(body.scopes) <= set(available(request)):
            fail(403, "token.forbidden")
        if body.objectId:
            if set(GLOBAL_SCOPES).intersection(body.scopes):
                fail(422, "token.bound")
            role = (
                "manager"
                if any(scope.startswith("documents:") for scope in body.scopes)
                else "recorder"
                if "ledger:write" in body.scopes
                else "viewer"
            )
            require_access(request, "object", body.objectId, role)
            if not db.execute("SELECT id FROM objects WHERE id=%s", (body.objectId,)).fetchone():
                fail(404, "not_found")
        now = now_ms()
        if (
            db.execute(
                """SELECT count(*) FROM api_tokens WHERE user_id=%s AND revoked_at IS NULL
                       AND expires_at>%s""",
                (user_id, now),
            ).fetchone()[0]
            >= 25
        ):
            fail(409, "token.limit")
        secret = "uc_" + secrets.token_urlsafe(32)
        row = db.execute(
            """INSERT INTO api_tokens(user_id,name,digest,prefix,scopes,object_id,generation,
            issued_to,created_at,expires_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
            (
                user_id,
                body.name,
                sha256(secret.encode()).digest(),
                secret[:11],
                json.dumps(body.scopes),
                body.objectId,
                generation(db) if body.objectId else None,
                identity(request.app.state.config.auth, request.state.user),
                now,
                now + body.expiresInDays * 86400000,
            ),
        ).fetchone()
        audit(request, "issue_api_token", subject_id=user_id, object_id=body.objectId)
    return {"token": secret, "details": details(row)}


@router.delete("/me/tokens/{token_id}", status_code=204)
def revoke_token(token_id: ID, request: Request):
    """Revoke one of your tokens immediately. Requires a browser session."""
    uid = owner(request)
    db = request.state.db
    with transaction(db):
        if not db.execute(
            "UPDATE api_tokens SET revoked_at=%s WHERE id=%s AND user_id=%s AND revoked_at IS NULL",
            (now_ms(), token_id, uid),
        ).rowcount:
            fail(404, "not_found")
        audit(request, "revoke_api_token", subject_id=uid)
    return Response(status_code=204)
