"""Administration of allowlisted accounts, property grants and the access history."""

import re
from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, StrictBool

from .auth import issuer_aliases
from .core import audit, fail, now_ms, require_admin, transaction
from .rules import MAX_ID, valid_id

router = APIRouter(prefix="/api/admin", tags=["Access management"])
Role = Literal["viewer", "recorder", "manager"]


class GrantRequest(BaseModel):
    role: Role


class DisabledRequest(BaseModel):
    disabled: StrictBool


class ObjectSummary(BaseModel):
    id: int
    name: str


class Account(BaseModel):
    id: int
    name: str
    email: str
    disabled: bool
    admin: bool
    canDisable: bool
    activeTokens: int


class Grant(GrantRequest):
    object_id: int
    user_id: int


class AuditEntry(BaseModel):
    id: int
    at: int
    actor_id: int
    action: str
    object_id: int | None
    subject_id: int | None
    old_role: str | None
    new_role: str | None
    ledger: str | None


class SigningStatus(BaseModel):
    activeKeys: int
    expiresSoon: bool
    usableUntil: str | None


class AccessInfo(BaseModel):
    mode: Literal["shared", "scoped"]
    users: list[Account]
    allAdmins: bool
    objects: list[ObjectSummary]
    grants: list[Grant]
    audit: list[AuditEntry]
    auditBefore: int | None
    saml: SigningStatus | None


def _admin(request):
    config = request.app.state.config.auth
    if not config.enabled:
        fail(404, "not_found")
    require_admin(request)
    return config


def _account(request, user_id):
    # Check the role again after the transaction has refreshed the caller's identity.
    require_admin(request)
    if valid_id(user_id):
        row = request.state.db.execute(
            """
            SELECT id,email FROM users WHERE id=%s AND issuer=ANY(%s)
        """,
            (user_id, list(issuer_aliases(request.app.state.config.auth))),
        ).fetchone()
        if row:
            return row
    fail(404, "not_found")


@router.get("/access", response_model=AccessInfo)
def access(request: Request, before: str | None = None):
    """List accounts, property roles and up to 100 audit records. Pass auditBefore as before for older records."""
    config = _admin(request)
    before = str(MAX_ID) if before is None else before
    if (
        len(request.query_params.getlist("before")) > 1
        or not re.fullmatch(r"[0-9]{1,16}", before)
        or not valid_id(int(before))
    ):
        fail(400, "id.invalid")
    db = request.state.db
    issuers = list(issuer_aliases(config))
    users = []
    for row in db.execute(
        """
        SELECT u.id, u.name, u.email, d.user_id IS NOT NULL AS disabled,
            (SELECT count(*) FROM api_tokens t WHERE t.user_id=u.id AND t.revoked_at IS NULL
             AND t.expires_at>%s) AS "activeTokens"
        FROM users u LEFT JOIN disabled_accounts d ON u.id = d.user_id
        WHERE u.issuer = ANY(%s) ORDER BY u.email, u.id
    """,
        (now_ms(), issuers),
    ):
        named = row["email"].lower() in config.admin_emails
        users.append(
            {
                **dict(row),
                "disabled": bool(row["disabled"]),
                "admin": not config.admin_emails or named,
                "canDisable": row["id"] != request.state.user["id"] and not named,
            }
        )
    entries = [
        dict(row)
        for row in db.execute(
            """
        SELECT id, at, actor_id, action, object_id, subject_id, old_role, new_role, ledger
        FROM access_audit WHERE id < %s ORDER BY id DESC LIMIT 101
    """,
            (int(before),),
        )
    ]
    grants = []
    if config.mode == "scoped":
        grants = [
            dict(row)
            for row in db.execute(
                """
            SELECT a.object_id, a.user_id, a.role FROM object_access a JOIN users u ON a.user_id=u.id
            WHERE u.issuer=ANY(%s) ORDER BY a.object_id, a.user_id
        """,
                (issuers,),
            )
        ]
    return {
        "mode": config.mode,
        "users": users,
        "allAdmins": not config.admin_emails,
        "objects": [dict(row) for row in db.execute("SELECT id,name FROM objects ORDER BY id")],
        "grants": grants,
        "audit": entries[:100],
        "auditBefore": entries[99]["id"] if len(entries) > 100 else None,
        "saml": config.saml.signing_status() if config.saml else None,
    }


def _grant(request, object_id, user_id, role):
    config = _admin(request)
    db = request.state.db
    if config.mode != "scoped" or not valid_id(object_id):
        fail(404, "not_found")
    with transaction(db):
        _account(request, user_id)
        if not db.execute("SELECT 1 FROM objects WHERE id=%s", (object_id,)).fetchone():
            fail(404, "not_found")
        if role and db.execute("SELECT 1 FROM disabled_accounts WHERE user_id=%s", (user_id,)).fetchone():
            fail(409, "auth.invalidAccountState")
        old = db.execute(
            "SELECT role FROM object_access WHERE object_id=%s AND user_id=%s", (object_id, user_id)
        ).fetchone()
        previous = old["role"] if old else None
        if role != previous:
            if role is None:
                db.execute("DELETE FROM object_access WHERE object_id=%s AND user_id=%s", (object_id, user_id))
            else:
                db.execute(
                    """
                    INSERT INTO object_access (object_id, user_id, role) VALUES (%s, %s, %s)
                    ON CONFLICT (object_id, user_id) DO UPDATE SET role=excluded.role
                """,
                    (object_id, user_id, role),
                )
            audit(
                request,
                "set_object_access" if role else "remove_object_access",
                object_id,
                user_id,
                previous,
                role,
            )
    return Response(status_code=204)


@router.put("/access/{object_id}/{user_id}", status_code=204)
def grant(request: Request, object_id: int, user_id: int, body: GrantRequest):
    """Set an account's role on one property in scoped access mode."""
    return _grant(request, object_id, user_id, body.role)


@router.delete("/access/{object_id}/{user_id}", status_code=204)
def remove(request: Request, object_id: int, user_id: int):
    """Remove an account's role on one property in scoped access mode."""
    return _grant(request, object_id, user_id, None)


@router.post("/users/{user_id}/revoke-sessions", status_code=204)
def revoke_sessions(request: Request, user_id: int):
    """End all browser sessions for this account. Its API tokens remain active."""
    _admin(request)
    db = request.state.db
    with transaction(db):
        _account(request, user_id)
        db.execute("DELETE FROM sessions WHERE user_id=%s", (user_id,))
        audit(request, "revoke_sessions", subject_id=user_id)
    return Response(status_code=204)


@router.post("/users/{user_id}/revoke-tokens", status_code=204)
def revoke_tokens(request: Request, user_id: int):
    """Retire all API tokens of one account without ending sessions or changing property roles."""
    _admin(request)
    require_admin(request, named=True)
    db = request.state.db
    with transaction(db):
        _account(request, user_id)
        now = now_ms()
        if db.execute(
            "UPDATE api_tokens SET revoked_at=%s WHERE user_id=%s AND revoked_at IS NULL AND expires_at>%s",
            (now, user_id, now),
        ).rowcount:
            audit(request, "revoke_account_tokens", subject_id=user_id)
    return Response(status_code=204)


@router.put("/users/{user_id}/disabled", status_code=204)
def disable_account(request: Request, user_id: int, body: DisabledRequest):
    """Disabling removes sessions, API tokens and property roles. Enabling does not restore them."""
    config = _admin(request)
    disabled = body.disabled
    db = request.state.db
    with transaction(db):
        account = _account(request, user_id)
        if disabled:
            if user_id == request.state.user["id"] or account["email"].lower() in config.admin_emails:
                fail(409, "auth.configuredAdmin")
            db.execute("INSERT INTO disabled_accounts(user_id) VALUES (%s) ON CONFLICT DO NOTHING", (user_id,))
            db.execute("DELETE FROM sessions WHERE user_id=%s", (user_id,))
            db.execute("DELETE FROM api_tokens WHERE user_id=%s", (user_id,))
            for grant in db.execute("SELECT object_id, role FROM object_access WHERE user_id=%s", (user_id,)):
                audit(request, "remove_object_access", grant["object_id"], user_id, grant["role"])
            db.execute("DELETE FROM object_access WHERE user_id=%s", (user_id,))
        else:
            db.execute("DELETE FROM disabled_accounts WHERE user_id=%s", (user_id,))
        audit(request, "disable_account" if disabled else "enable_account", subject_id=user_id)
    return Response(status_code=204)
