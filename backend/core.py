"""Shared database, identity and authorization invariants."""

import time
from contextlib import contextmanager
from typing import NoReturn
from uuid import uuid4

import psycopg


class ApiError(Exception):
    def __init__(self, status, code, **params):
        self.status, self.code, self.params = status, code, params
        super().__init__(code)


def fail(status: int, code: str, **params) -> NoReturn:
    raise ApiError(status, code, **params)


def now_ms():
    return time.time_ns() // 1_000_000


def generation(db):
    return db.execute("SELECT generation FROM backup_state WHERE id=1").fetchone()[0]


def rotate_generation(db):
    """Retire property keys before any restored ID can refer to a different property."""
    new = str(uuid4())
    db.execute("UPDATE backup_state SET generation=%s WHERE id=1", (new,))
    db.execute(
        "UPDATE api_tokens SET revoked_at=%s WHERE object_id IS NOT NULL AND revoked_at IS NULL", (now_ms(),)
    )
    if db.request is not None:
        db.request.state.generation = new


def check_generation(request):
    if (
        request.method in {"GET", "HEAD", "OPTIONS"}
        or not request.scope["path"].startswith("/api/")
        or request.scope["path"] == "/api/me/preferences"
    ):
        return
    token = request.headers.get("X-Data-Generation")
    if not token:
        fail(428, "data.generationRequired")
    if token != generation(request.state.db):
        fail(409, "data.stale")


def end_read_view(request):
    """Release a GET/HEAD REPEATABLE READ snapshot before slow I/O or post-I/O freshness checks."""
    if request is None or request.method not in {"GET", "HEAD"}:
        return
    db = getattr(request.state, "db", None)
    if db is not None and db.info.transaction_status == psycopg.pq.TransactionStatus.INTRANS:
        db.rollback()


def reauthorize(request):
    from . import auth, tokens

    end_read_view(request)
    if request.state.user:
        if request.state.token:
            user = tokens.authenticate(request, touch=False)
        else:
            user = auth.load_user(request)
        if not user or user["id"] != request.state.user["id"]:
            fail(401, "auth.required")
        request.state.user = user
    if (
        request.method in {"GET", "HEAD"}
        and getattr(request.state, "generation", None)
        and generation(request.state.db) != request.state.generation
    ):
        fail(409, "data.stale")
    check_generation(request)
    for check in getattr(request.state, "permissions", ()):
        _check_access(request, *check)


@contextmanager
def transaction(db, *, check_auth=True):
    db.execute("BEGIN")
    try:
        db.execute("SELECT generation FROM backup_state WHERE id=1 FOR UPDATE")
        # A long upload or a queued writer may have outlived its grants.
        if check_auth and getattr(db, "request", None) is not None:
            reauthorize(db.request)
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise


def admin(request):
    auth = request.app.state.config.auth
    if not auth.enabled:
        return True
    user = request.state.user
    return bool(user and (not auth.admin_emails or user["email"].lower() in auth.admin_emails))


def require_admin(request, named=False):
    if not admin(request) or (named and not request.app.state.config.auth.admin_emails):
        fail(403, "auth.adminRequired")


def audit(request, action, object_id=None, subject_id=None, old_role=None, new_role=None):
    if not request.state.user:
        return
    db = request.state.db
    db.execute(
        """INSERT INTO access_audit(at,actor_id,action,object_id,subject_id,old_role,new_role,ledger)
        VALUES(%s,%s,%s,%s,%s,%s,%s,%s)""",
        (
            now_ms(),
            request.state.user["id"],
            action,
            object_id,
            subject_id,
            old_role,
            new_role,
            generation(db)[:12],
        ),
    )


_OBJECTS = {
    "object": "SELECT id FROM objects WHERE id=%s",
    "meter": "SELECT object_id FROM meters WHERE id=%s",
    "reading": "SELECT m.object_id FROM readings r JOIN meters m ON r.meter_id=m.id WHERE r.id=%s",
    "refill": "SELECT m.object_id FROM refills r JOIN meters m ON r.meter_id=m.id WHERE r.id=%s",
    "tankLevel": "SELECT m.object_id FROM tank_levels r JOIN meters m ON r.meter_id=m.id WHERE r.id=%s",
}
_LEVEL = {"viewer": 1, "recorder": 2, "manager": 3}


def _restricted(request):
    return request.app.state.config.auth.mode == "scoped" and not admin(request)


def _check_access(request, source, id, role):
    bound = (request.state.token or {}).get("object_id")
    if not _restricted(request) and not bound:
        return
    if type(id) is not int or not 0 < id < 2**53:
        fail(404, "not_found")
    db = request.state.db
    obj = db.execute(_OBJECTS[source], (id,)).fetchone()
    if not obj or (bound and obj[0] != bound):
        fail(404, "not_found")
    if _restricted(request):
        grant = db.execute(
            "SELECT role FROM object_access WHERE object_id=%s AND user_id=%s", (obj[0], request.state.user["id"])
        ).fetchone()
        if not grant or _LEVEL.get(grant[0], 0) < _LEVEL[role]:
            fail(404, "not_found")


def require_access(request, source, id, role):
    _check_access(request, source, id, role)
    if not hasattr(request.state, "permissions"):
        request.state.permissions = set()
    request.state.permissions.add((source, id, role))


def visible_objects(request, objects):
    bound = (request.state.token or {}).get("object_id")
    if bound:
        objects = [obj for obj in objects if obj["id"] == bound]
    if not _restricted(request):
        return objects
    grants = dict(
        request.state.db.execute(
            "SELECT object_id,role FROM object_access WHERE user_id=%s", (request.state.user["id"],)
        )
    )
    return [{**dict(obj), "role": grants[obj["id"]]} for obj in objects if obj["id"] in grants]
