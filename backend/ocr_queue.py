"""Small local queue shared by the API and a single offline OCR worker."""

import json
import os
import re
import shutil
import stat
import tempfile
import time
from datetime import date
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .document_ocr import DOCUMENT_UNITS, valid_provider
from .rules import CURRENCIES, MAX_VALUE
from .tariff import UNITS as TARIFF_UNITS

NAME = re.compile(
    r"[a-f0-9]{64}-(?:(" + "|".join(TARIFF_UNITS) + r")|(?P<document>" + "|".join(DOCUMENT_UNITS) + r")-doc)"
)
RESULT_LIMIT = 16384
PENDING = 900
LIFETIME = 86400
HEARTBEAT = ".worker-heartbeat"


class Suggestion(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    value: float | str
    excerpt: str = Field(max_length=220)


class Status(BaseModel):
    state: Literal["disabled", "idle", "pending", "ready", "failed"]
    revision: str | None = None
    suggestions: dict[str, Suggestion] | None = None
    truncated: bool | None = None


def prepare(path):
    if not path:
        return None
    root = Path(path)
    if not root.is_absolute():
        raise ValueError("OCR_SPOOL_DIR must be absolute")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.geteuid()
        or (stat.S_IMODE(info.st_mode) & ~stat.S_ISGID) != 0o700
    ):
        raise ValueError("OCR_SPOOL_DIR must be a private directory with mode 0700")
    return root.resolve()


def write(path, body):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(body)
            f.close()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def read(path, maximum):
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > maximum or info.st_nlink != 1:
            raise ValueError("Invalid job file")
        data = f.read(maximum + 1)
        if len(data) != info.st_size:
            raise ValueError("Truncated job file")
        return data


def result(job):
    payload = json.loads(read(job / "result.json", RESULT_LIMIT))
    if (
        not isinstance(payload, dict)
        or payload.get("state") != "ready"
        or not isinstance(payload.get("suggestions"), dict)
    ):
        return {"state": "failed"}
    allowed = {
        "pricePerUnit",
        "pricePerKwh",
        "annualBasePrice",
        "validFrom",
        "calorificValue",
        "conditionNumber",
        "wastewaterPricePerM3",
        "wastewaterAnnualBasePrice",
    }
    name = NAME.fullmatch(job.name)
    if not name:
        return {"state": "failed"}
    document = name["document"]
    if document:
        allowed.update(
            {"provider", "invoiceDate", "deliveryDate", "quantity", "total", "unit", "currency", "unitPrice"}
        )
    items = {}
    for key, raw in payload["suggestions"].items():
        if key not in allowed:
            continue
        item = Suggestion.model_validate(raw)
        if key in {"validFrom", "invoiceDate", "deliveryDate"}:
            if not isinstance(item.value, str) or not re.fullmatch(r"\d{4}-\d\d-\d\d", item.value):
                continue
            date.fromisoformat(item.value)
        elif key == "provider":
            if not isinstance(item.value, str) or not valid_provider(item.value):
                continue
        elif key == "unit":
            if item.value != DOCUMENT_UNITS[document]:
                continue
        elif key == "currency":
            if item.value not in CURRENCIES:
                continue
        elif not isinstance(item.value, float) or not 0 <= item.value <= MAX_VALUE:
            continue
        items[key] = item
    if "unit" not in items:
        items.pop("quantity", None)
    if "currency" not in items:
        items.pop("total", None)
    if not {"currency", "unit"} <= items.keys():
        items.pop("unitPrice", None)
    return {"state": "ready", "suggestions": items, "truncated": payload.get("truncated") is True}


def pending_since(job, created):
    # Claiming input.pdf updates directory mtime. Use the original PDF age across worker restarts.
    for name in ("input.pdf", "work.pdf"):
        try:
            return min(created, (job / name).lstat().st_mtime)
        except FileNotFoundError:
            continue
    return created


def status(job):
    try:
        info = job.lstat()
    except FileNotFoundError:
        return {"state": "idle"}
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("Invalid job")
    try:
        if time.time() - (job / "result.json").lstat().st_mtime < LIFETIME:
            return result(job)
    except FileNotFoundError:
        if time.time() - pending_since(job, info.st_mtime) < PENDING:
            return {"state": "pending"}
    except ValueError, RecursionError:
        pass
    return {"state": "failed"}


def jobs(root, prune=True):
    for job in root.iterdir():
        if not NAME.fullmatch(job.name):
            continue
        try:
            info = job.lstat()
            if not stat.S_ISDIR(info.st_mode):
                continue
            done = (job / "result.json").exists()
            born = (job / "result.json").lstat().st_mtime if done else pending_since(job, info.st_mtime)
            if prune and time.time() - born > (LIFETIME if done else PENDING):
                shutil.rmtree(job)
            else:
                yield born, job, done
        except FileNotFoundError:
            continue


def enqueue(job, pdf):
    prepare(job.parent)
    queued = list(jobs(job.parent))
    existing = status(job)
    if existing["state"] in {"ready", "pending"}:
        return existing
    if sum(not done for _, _, done in queued) >= 6:
        return None
    if existing["state"] == "idle" and len(queued) >= 64:
        completed = sorted((entry for entry in queued if entry[2]), key=lambda entry: entry[0])
        evict = len(queued) - 63
        if len(completed) < evict:
            return None
        for _, stale, _ in completed[:evict]:
            shutil.rmtree(stale, ignore_errors=True)
    if existing["state"] == "failed":
        shutil.rmtree(job)
    job.mkdir(mode=0o700)
    try:
        write(job / "input.pdf", pdf)
    except OSError:
        shutil.rmtree(job, ignore_errors=True)
        raise
    return {"state": "pending"}
