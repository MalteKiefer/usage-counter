"""Personal API keys never outlive their owner's access."""

import json
import re
import secrets
from hashlib import sha256

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .core import admin, audit, fail, generation, now_ms, require_access, transaction
from .rules import ID

router = APIRouter(prefix="/api", tags=["API access"])
USER_SCOPES = ("ledger:read", "ledger:write", "documents:read", "documents:write", "preferences:write")
ADMIN_SCOPES = ("backups:read", "backups:run", "backups:manage", "backups:restore", "access:manage")
GLOBAL_SCOPES = (*ADMIN_SCOPES, "preferences:write")
KEY = re.compile(r"Bearer (uc_[a-zA-Z0-9_-]{43})", re.IGNORECASE)


def action_scope(path, method):
    """Match concrete paths and path templates. An unknown operation is never delegated."""
    read = method in {"GET", "HEAD"}
    if path in ("/api/context", "/api/session"):
        return "identity"
    if path == "/api/me/preferences":
        return "preferences:write"
    if path == "/api/admin/b2" or path.startswith("/api/admin/b2/"):
        parts = path.split("/")
        if read:
            return "backups:read"
        if method == "POST" and (
            (len(parts) == 6 and parts[-1] in {"backup", "check", "test", "list"})
            or (len(parts) == 7 and parts[-1] == "test")
        ):
            return "backups:run"
        if method == "POST" and len(parts) == 6 and parts[-1] == "restore":
            return "backups:restore"
        return "backups:manage"
    if path.startswith(("/api/admin/access", "/api/admin/users/")):
        return "access:manage"
    if path in {"/api/backup", "/api/backup/recovery"}:
        return "backups:read"
    if path in {"/api/restore", "/api/restore/preview"}:
        return "backups:restore"
    if path == "/api/water-migration":
        return "backups:read" if read else "backups:restore"
    if path.startswith("/api/meters/") and "/contract-document" in path:
        return "documents:read" if read else "documents:write"
    if path == "/api/energy-prices" or path.split("/")[2:3] in (
        ["objects"],
        ["meters"],
        ["readings"],
        ["refills"],
        ["tank-levels"],
    ):
        return "ledger:read" if read else "ledger:write"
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
    if row["object_id"] and (
        required in GLOBAL_SCOPES
        or path == "/api/objects"
        and request.method == "POST"
        or request.method == "DELETE"
        and re.fullmatch(r"/api/objects/[^/]+", path)
    ):
        fail(403, "token.forbidden")
    if required in ADMIN_SCOPES and auth.admin_emails and user["email"].lower() not in auth.admin_emails:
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
        max_length=10,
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
    return list(USER_SCOPES + (ADMIN_SCOPES if admin(request) else ()))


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
