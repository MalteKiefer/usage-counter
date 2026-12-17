"""Persistent B2 destinations. No secret fields are selected for the status API."""

import hashlib
import json
import os
import re
import secrets
import stat
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .b2_restic import B2Error

REGION = re.compile(r"[a-z]{2}-[a-z]{2,16}-[0-9]{3}")
JOB_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}")
POLICY = {
    "intervalHours": 24,
    "keepLast": 7,
    "keepDaily": 7,
    "keepWeekly": 4,
    "keepMonthly": 12,
    "autoPrune": False,
}
LEGACY_FILES = ("keyIdFile", "applicationKeyFile", "passwordFile")

SCHEMA = """
CREATE TABLE IF NOT EXISTS b2_meta (name TEXT PRIMARY KEY, value BYTEA NOT NULL);
CREATE TABLE IF NOT EXISTS b2_accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL, credentials BYTEA NOT NULL
);
CREATE TABLE IF NOT EXISTS b2_buckets (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES b2_accounts(id), name TEXT NOT NULL,
    label TEXT NOT NULL, UNIQUE (account_id, name)
);
CREATE TABLE IF NOT EXISTS b2_jobs (
    id TEXT PRIMARY KEY, bucket_id TEXT NOT NULL REFERENCES b2_buckets(id), prefix TEXT NOT NULL,
    password BYTEA NOT NULL, interval_hours INTEGER NOT NULL, keep_last INTEGER NOT NULL,
    keep_daily INTEGER NOT NULL, keep_weekly INTEGER NOT NULL, keep_monthly INTEGER NOT NULL,
    auto_prune BOOLEAN NOT NULL
);
"""
JOBS = """
SELECT j.id, j.prefix, j.bucket_id AS "bucketId", b.name AS bucket, b.label AS "bucketLabel",
    a.id AS "accountId", a.region, a.name AS tenant, j.interval_hours AS "intervalHours",
    j.keep_last AS "keepLast", j.keep_daily AS "keepDaily", j.keep_weekly AS "keepWeekly",
    j.keep_monthly AS "keepMonthly", j.auto_prune AS "autoPrune"
FROM b2_jobs j JOIN b2_buckets b ON b.id=j.bucket_id JOIN b2_accounts a ON a.id=b.account_id
"""


def require(condition, code="b2.invalid"):
    if not condition:
        raise B2Error(code)


def text(value, maximum=80):
    require(
        isinstance(value, str)
        and value
        and len(value) <= maximum
        and value.isprintable()
        and value.strip() == value
    )
    return value


def valid_bucket(name):
    return (
        isinstance(name, str)
        and re.fullmatch(r"[a-z0-9][a-z0-9.-]{4,61}[a-z0-9]", name)
        and ".." not in name
        and not (name.count(".") == 3 and all(part.isdecimal() for part in name.split(".")))
        and not name.startswith(("b2-", "xn--", "sthree-", "amzn-s3-demo-"))
        and not name.endswith(("-s3alias", "--ol-s3", ".mrap", "--x-s3", "--table-s3"))
    )


def credentials(key_id, application_key):
    for value in (key_id, application_key):
        require(isinstance(value, str) and re.fullmatch(r"[!-~]{1,4096}", value), "b2.secret")
    require(":" not in key_id and key_id != application_key, "b2.secret")
    return key_id, application_key


def read_private(path, limit, *, owner_only=False):
    require(isinstance(path, str) and os.path.isabs(path) and os.path.normpath(path) == path, "b2.secret")
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, "b2.secret")
        if owner_only:
            require(info.st_uid == os.geteuid() and info.st_nlink == 1 and not info.st_mode & 0o077, "b2.secret")
        value = file.read(limit + 1)
        require(len(value) == info.st_size, "b2.secret")
        return value


class Vault:
    """Versioned AES-GCM envelope, bound to the purpose and the owning row."""

    def __init__(self, path):
        self.path = path

    def _cipher(self, db):
        probe = db.execute("SELECT value FROM b2_meta WHERE name='key'").fetchone()
        try:
            if probe is None:
                require(not db.execute("SELECT 1 FROM b2_accounts LIMIT 1").fetchone(), "b2.secret")
            if probe is None and not os.path.lexists(self.path):
                # O_EXCL prevents replacing a key, including a dangling symbolic link.
                with open(self.path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as file:
                    file.write(secrets.token_bytes(32))
                    file.flush()
                    os.fsync(file.fileno())
            key = read_private(self.path, 32, owner_only=True)
            require(len(key) == 32, "b2.secret")
            cipher = AESGCM(key)
            if probe is None:
                nonce = secrets.token_bytes(12)
                marker = nonce + cipher.encrypt(nonce, b"", b"usage-counter:b2:key:v1")
                db.execute("INSERT INTO b2_meta VALUES ('key',%s)", (marker,))
            else:
                cipher.decrypt(probe[0][:12], probe[0][12:], b"usage-counter:b2:key:v1")
            return cipher
        except OSError, InvalidTag, ValueError:
            raise B2Error("b2.secret") from None

    def seal(self, db, purpose, value):
        nonce = secrets.token_bytes(12)
        plain = json.dumps(value, ensure_ascii=False).encode()
        return nonce + self._cipher(db).encrypt(nonce, plain, ("b2:v1:" + purpose).encode())

    def open(self, db, purpose, blob):
        try:
            return json.loads(self._cipher(db).decrypt(blob[:12], blob[12:], ("b2:v1:" + purpose).encode()))
        except InvalidTag, ValueError:
            raise B2Error("b2.secret") from None

    def account(self, db, account_id):
        row = db.execute("SELECT credentials FROM b2_accounts WHERE id=%s", (text(account_id),)).fetchone()
        require(row)
        return self.open(db, "account:" + account_id, row[0])

    def password(self, db, job_id):
        row = db.execute("SELECT password FROM b2_jobs WHERE id=%s", (job_id,)).fetchone()
        require(row)
        return self.open(db, "job:" + job_id, row[0])


def target(job):
    # Preserve the schedule and last known success recorded by previous installations.
    labels = [job[key] for key in ("id", "region", "bucket", "prefix")]
    return hashlib.sha256(json.dumps(labels, separators=(",", ":")).encode()).hexdigest()


def jobs(db):
    return [dict(row) for row in db.execute(JOBS + " ORDER BY j.id")]


def valid_prefix(prefix):
    return all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", part) for part in prefix.split("/"))


def add_account(db, vault, name, region, keys, provider_id):
    require(db.execute("SELECT count(*) FROM b2_accounts").fetchone()[0] < 64)
    require(REGION.fullmatch(text(region)))
    account_id = uuid4().hex
    sealed = vault.seal(db, "account:" + account_id, [*credentials(*keys), provider_id])
    db.execute("INSERT INTO b2_accounts VALUES (%s,%s,%s,%s)", (account_id, text(name), region, sealed))
    return account_id


def add_bucket(db, account_id, name, label):
    require(valid_bucket(name))
    require(db.execute("SELECT count(*) FROM b2_buckets").fetchone()[0] < 256)
    bucket_id = uuid4().hex
    db.execute("INSERT INTO b2_buckets VALUES (%s,%s,%s,%s)", (bucket_id, account_id, name, text(label)))
    return bucket_id


def save_job(db, vault, values, current=None):
    require(not (values.keys() - (POLICY.keys() | {"id", "bucketId", "prefix", "password"})))
    job = {**POLICY, **(current or {}), **values}
    job_id = text(job.get("id"), 64)
    require(JOB_ID.fullmatch(job_id))
    bucket_id = text(job.get("bucketId"))
    prefix = text(job.get("prefix"), 256)
    require(valid_prefix(prefix))
    if current:
        require(all(current[key] == job[key] for key in ("id", "bucketId", "prefix")))
    bucket = db.execute("SELECT account_id,name FROM b2_buckets WHERE id=%s", (bucket_id,)).fetchone()
    require(bucket)
    others = jobs(db)
    require(current or len(others) < 64)
    for other in others:
        if current and other["id"] == job_id:
            continue
        a, b = prefix + "/", other["prefix"] + "/"
        require(
            other["id"] != job_id
            and (other["bucket"] != bucket["name"] or not (a.startswith(b) or b.startswith(a))),
            "b2.overlap",
        )
    for field in POLICY:
        value = job[field]
        if field == "autoPrune":
            require(type(value) is bool)
        else:
            require(
                type(value) is int
                and (1 if field == "keepLast" else 0) <= value <= (8760 if field == "intervalHours" else 10000)
            )
    if not current or "password" in values:
        password = text(values.get("password"), 4096)
        require(
            len(password) >= 16 and len(set(password)) >= 4 and password not in vault.account(db, bucket[0])[:2],
            "b2.password",
        )
        sealed = vault.seal(db, "job:" + job_id, password)
    else:
        sealed = db.execute("SELECT password FROM b2_jobs WHERE id=%s", (job_id,)).fetchone()[0]
    params = [sealed, *(job[key] for key in POLICY)]
    if current:
        db.execute(
            """UPDATE b2_jobs SET password=%s,interval_hours=%s,keep_last=%s,keep_daily=%s,keep_weekly=%s,
            keep_monthly=%s,auto_prune=%s WHERE id=%s""",
            (*params, job_id),
        )
    else:
        db.execute(
            "INSERT INTO b2_jobs VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)", (job_id, bucket_id, prefix, *params)
        )
    return job_id


def import_legacy(db, vault, file):
    """Import trusted, administrator-mounted v4 configuration exactly once."""
    if not file or db.execute("SELECT 1 FROM b2_meta WHERE name='imported'").fetchone():
        return
    config = json.loads(read_private(file, 128 * 1024).decode("utf-8-sig"))
    require(isinstance(config, list) and 1 <= len(config) <= 64)
    accounts = {}
    buckets = {}
    for raw in config:
        require(isinstance(raw, dict))
        require(
            not (raw.keys() - (POLICY.keys() | set(LEGACY_FILES) | {"id", "tenant", "region", "prefix", "bucket"}))
        )
        files = tuple(raw.pop(name) for name in LEGACY_FILES)
        require(len(set(files)) == 3)
        key_id, key, password = [
            read_private(path, 4096).decode("utf-8-sig").removesuffix("\n").removesuffix("\r") for path in files
        ]
        region = text(raw.pop("region"))
        label = text(raw.pop("tenant", None) or raw.get("id"))
        name = text(raw.pop("bucket"))
        account_key = (label, region, key_id, key)
        if account_key not in accounts:
            accounts[account_key] = add_account(db, vault, label, region, (key_id, key), None)
        account_id = accounts[account_key]
        if (account_id, name) not in buckets:
            buckets[account_id, name] = add_bucket(db, account_id, name, name)
        save_job(db, vault, {**raw, "password": password, "bucketId": buckets[account_id, name]})
    db.execute("INSERT INTO b2_meta VALUES ('imported',%s)", (b"1",))
