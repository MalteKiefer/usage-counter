"""Review historical water readings. Apply explicit, verified corrections under a write reservation."""

import argparse
import json
import math
import os
import tempfile
import uuid
from collections import defaultdict
from contextlib import closing
from pathlib import Path
from typing import Annotated

import psycopg
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from . import rules
from .core import fail, now_ms, reauthorize, require_admin, rotate_generation, transaction
from .db import connect, database_url
from .rules import ID, Problem

router = APIRouter(prefix="/api/water-migration", tags=["Water review"])
MAX_CORRECTIONS = 500
DAY = 86_400_000


class Correction(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    id: ID
    meterId: ID
    readAt: rules.Minute
    expected: Annotated[float, Field(ge=0)]
    corrected: Annotated[float, Field(ge=0)]

    @model_validator(mode="after")
    def check_values(self):
        if self.expected == self.corrected or not rules.parse_minute(self.readAt):
            raise ValueError("Invalid correction")
        return self


class Plan(BaseModel):
    plan: Annotated[list[Correction], Field(min_length=1, max_length=MAX_CORRECTIONS)]

    @model_validator(mode="wrap")
    @classmethod
    def validate_request(cls, data, handler):
        try:
            return handler(data)
        except ValidationError:
            raise Problem("waterMigration.planInvalid") from None


class Issue(BaseModel):
    id: ID
    meterId: ID
    objectId: ID
    meterName: str
    objectName: str
    timeZone: str | None
    readAt: str
    value: float
    previousValue: float | None
    previousReadAt: str | None
    intervalMinutes: float | None
    dailyRate: float | None
    reasons: list[str]


class Review(BaseModel):
    metersWithReadings: int
    readings: int
    issues: list[Issue]
    suggestedPlan: list[Correction]


class Receipt(BaseModel):
    corrected: int
    backup: str


def water_series(db, meter_id=None):
    rows = db.execute(
        """
        SELECT r.id,r.meter_id AS "meterId",r.read_at AS "readAt",r.meter AS value,m.name AS "meterName",
               m.object_id AS "objectId",o.name AS "objectName",o.time_zone AS "timeZone"
        FROM readings r JOIN meters m ON m.id=r.meter_id JOIN objects o ON o.id=m.object_id
        WHERE m.kind='water' AND (%s::bigint IS NULL OR m.id=%s) ORDER BY m.id,r.id
    """,
        (meter_id, meter_id),
    )
    result = defaultdict(list)
    for row in rows:
        stamp = rules.chronology_key(row["readAt"], row["timeZone"])
        result[row["meterId"]].append(dict(row) | {"time": stamp})
    for series in result.values():
        series.sort(key=lambda row: (row["time"] or 0, row["id"]))
    return result


def scale_candidate(row, before, previous, following, interval):
    value = row["value"]
    if (
        not before
        or not interval
        or interval <= 0
        or previous <= 0
        or not float(value).is_integer()
        or value - previous < 1000
        or value / previous < 100
    ):
        return None
    corrected = value / 1000
    if (
        corrected < previous
        or corrected - previous > max(25, 20 * interval / DAY)
        or following
        and corrected > following["value"]
    ):
        return None
    return {
        "id": row["id"],
        "meterId": row["meterId"],
        "readAt": row["readAt"],
        "expected": value,
        "corrected": corrected,
    }


def inspect_series(groups):
    issues = []
    proposals = []
    for series in groups.values():
        previous = None
        for index, row in enumerate(series):
            before = series[index - 1] if index else None
            following = series[index + 1] if index + 1 < len(series) else None
            interval = None
            if before and before["time"] is not None and row["time"] is not None:
                interval = row["time"] - before["time"]
            change = row["value"] - before["value"] if before else 0
            rate = change * DAY / interval if interval and interval > 0 else None
            proposal = scale_candidate(row, before, previous, following, interval)
            reasons = []
            if row["time"] is None:
                reasons.append("invalid-timestamp")
            if interval == 0:
                reasons.append("duplicate-time")
            if change < 0:
                reasons.append("counter-decrease")
            if interval and 0 < interval < 3_600_000 and change > 0:
                reasons.append("short-interval")
            if rate is not None and rate >= 100:
                reasons.append("high-daily-rate")
            if proposal:
                reasons.append("possible-litres-stored-as-cubic-metres")
                proposals.append(proposal)
            previous = proposal["corrected"] if proposal else row["value"]
            if reasons:
                issue = {key: value for key, value in row.items() if key != "time"}
                issues.append(
                    issue
                    | {
                        "previousReadAt": before["readAt"] if before else None,
                        "previousValue": before["value"] if before else None,
                        "intervalMinutes": interval / 60_000 if interval is not None else None,
                        "dailyRate": rate if rate is not None and math.isfinite(rate) else None,
                        "reasons": reasons,
                    }
                )
    return {
        "metersWithReadings": len(groups),
        "readings": sum(map(len, groups.values())),
        "issues": issues,
        "suggestedPlan": proposals,
    }


def verify_plan(groups, plan, require_proposal):
    edits = {row.id: row for row in plan}
    if not edits or len(edits) != len(plan):
        raise Problem("waterMigration.planInvalid")
    if require_proposal:
        proposals = {row["id"]: row for row in inspect_series(groups)["suggestedPlan"]}
        for edit in plan:
            if proposals.get(edit.id) != edit.model_dump():
                fail(409, "waterMigration.reviewChanged")
    for key in {row.meterId for row in plan}:
        previous_time = previous_value = None
        for row in groups.get(key, ()):
            edit = edits.pop(row["id"], None)
            if edit and (edit.meterId != key or edit.expected != row["value"] or edit.readAt != row["readAt"]):
                fail(409, "waterMigration.reviewChanged")
            value = edit.corrected if edit else row["value"]
            if (
                row["time"] is None
                or not rules.number(value)
                or value < 0
                or previous_time is not None
                and (previous_time >= row["time"] or previous_value > value)
            ):
                fail(409, "waterMigration.reviewChanged")
            previous_time, previous_value = row["time"], value
    if edits:
        fail(409, "waterMigration.reviewChanged")


def save_snapshot(dsn, destination, request):
    from .archive import create_snapshot

    # The source writer holds the application write lock until all edits have committed.
    # A separate, read-only snapshot sees the last committed state.
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".water-reading-backup-") as directory:
        create_snapshot(dsn, directory)
        temporary = Path(directory) / "usage.db"
        temporary.chmod(0o600)
        if request is not None:
            reauthorize(request)
            require_admin(request)
        # A hard link publishes a complete file and cannot replace an existing backup.
        os.link(temporary, destination)


def apply_plan(db, dsn, plan, destination, request=None):
    with transaction(db):
        if request is not None:
            require_admin(request)
        verify_plan(water_series(db), plan, request is not None)
        save_snapshot(dsn, destination, request)
        actor = (request.state.user or {}).get("id") if request is not None else None
        for edit in plan:
            updated = db.execute(
                "UPDATE readings SET meter=%s WHERE id=%s AND meter_id=%s AND read_at=%s AND meter=%s",
                (edit.corrected, edit.id, edit.meterId, edit.readAt, edit.expected),
            )
            if updated.rowcount != 1:
                fail(409, "waterMigration.reviewChanged")
            db.execute(
                """
                INSERT INTO reading_corrections
                  (reading_id,object_id,changed_at,user_id,old_value,new_value,old_note,new_note)
                SELECT r.id,m.object_id,%s,%s,%s,%s,r.note,r.note FROM readings r
                JOIN meters m ON m.id=r.meter_id WHERE r.id=%s
            """,
                (now_ms(), actor, edit.expected, edit.corrected, edit.id),
            )
        rotate_generation(db)


@router.get("", response_model=Review)
def review_water(request: Request):
    """Report suspicious water readings without changing their values."""
    require_admin(request)
    return inspect_series(water_series(request.state.db))


@router.post("", response_model=Receipt)
def apply_water(request: Request, body: Plan):
    """Apply at most 500 explicitly reviewed suggestions after a private, verified database snapshot."""
    require_admin(request)
    config = request.app.state.config
    lock = request.app.state.recovery_lock
    if not lock.acquire(blocking=False):
        fail(503, "waterMigration.unavailable")
    try:
        folder = Path(config.data_dir) / "water-migrations"
        folder.mkdir(mode=0o700, exist_ok=True)
        if folder.is_symlink() or folder.stat().st_mode & 0o077:
            fail(503, "waterMigration.unavailable")
        name = f"usage-counter-before-water-migration-{uuid.uuid4()}.ucarchive"
        apply_plan(request.state.db, config.database_url, body.plan, folder / name, request)
        return {"corrected": len(body.plan), "backup": name}
    except (OSError, psycopg.Error, ValueError):
        fail(503, "waterMigration.unavailable")
    finally:
        lock.release()


def main():
    from .core import ApiError

    parser = argparse.ArgumentParser(
        description="Review PostgreSQL water readings using DATABASE_URL, or apply a verified correction plan."
    )
    parser.add_argument("--meter", type=int)
    parser.add_argument("--apply", type=Path)
    parser.add_argument("--backup", type=Path)
    args = parser.parse_args()
    if (
        bool(args.apply) != bool(args.backup)
        or args.meter is not None
        and (args.apply or not rules.valid_id(args.meter))
    ):
        parser.error("Set DATABASE_URL and use [--meter ID] or --apply PLAN.json --backup NEW.ucarchive")
    try:
        dsn = database_url(os.environ)
        with closing(connect(dsn)) as db:
            if args.apply:
                rows = json.loads(args.apply.read_text(encoding="utf-8"))
                if not isinstance(rows, list):
                    raise Problem("waterMigration.planInvalid")
                plan = [Correction.model_validate(row) for row in rows]
                apply_plan(db, dsn, plan, args.backup.absolute())
                result = {"corrected": len(plan), "backup": str(args.backup.absolute())}
            else:
                db.execute("BEGIN READ ONLY")
                result = inspect_series(water_series(db, args.meter))
        print(json.dumps(result, indent=2, allow_nan=False))
    except (ApiError, Problem) as error:
        parser.exit(1, error.code + "\n")
    except (OSError, psycopg.Error, ValueError):
        parser.exit(1, "Water review failed. Check the source, correction plan and unused backup destination.\n")


if __name__ == "__main__":
    main()
