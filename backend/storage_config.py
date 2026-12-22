"""Persistent backup jobs and destinations. No secret fields are selected for the status API."""

import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import stat
from itertools import count
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class StorageError(Exception):
    """Only fixed, non-sensitive codes may cross the command/provider boundary."""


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

JOBS = """
SELECT j.id, j.prefix, j.storage_id AS "storageId", j.legacy_target AS "legacyTarget",
    t.name AS "storageName", t.provider, t.enabled, COALESCE(b.name,'') AS bucket,
    a.id AS "accountId", COALESCE(a.region,'') AS region, COALESCE(a.name,t.name) AS tenant,
    j.interval_hours AS "intervalHours", j.keep_last AS "keepLast", j.keep_daily AS "keepDaily",
    j.keep_weekly AS "keepWeekly", j.keep_monthly AS "keepMonthly", j.auto_prune AS "autoPrune"
FROM b2_jobs j JOIN storage_targets t ON t.id=j.storage_id
LEFT JOIN b2_buckets b ON b.id=t.bucket_id
LEFT JOIN b2_accounts a ON a.id=b.account_id
"""


def require(condition, code="storage.invalidEntry"):
    if not condition:
        raise StorageError(code)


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
        require(isinstance(value, str) and re.fullmatch(r"[!-~]{1,4096}", value), "storage.secret")
    require(":" not in key_id and key_id != application_key, "storage.secret")
    return key_id, application_key


def read_private(path, limit, *, owner_only=False):
    require(isinstance(path, str) and os.path.isabs(path) and os.path.normpath(path) == path, "storage.secret")
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, "storage.secret")
        if owner_only:
            require(
                info.st_uid == os.geteuid() and info.st_nlink == 1 and not info.st_mode & 0o077, "storage.secret"
            )
        value = file.read(limit + 1)
        require(len(value) == info.st_size, "storage.secret")
        return value


def vault_path(env, data_dir=""):
    """The original filename and encryption context must survive upgrades."""
    path = env.get("STORAGE_MASTER_KEY_FILE")
    legacy = env.get("B2_MASTER_KEY_FILE")
    if path and legacy and path != legacy:
        raise ValueError("Conflicting storage key paths")
    if not path and not legacy and not data_dir:
        raise ValueError("STORAGE_MASTER_KEY_FILE or DATA_DIR is required")
    selected = path or legacy or os.path.join(data_dir, "usage.b2.key")
    if not os.path.isabs(selected):
        raise ValueError("STORAGE_MASTER_KEY_FILE must be an absolute path")
    return selected


class Vault:
    """Versioned AES-GCM envelope, bound to the purpose and the owning row."""

    def __init__(self, path):
        self.path = path

    def cipher(self, db):
        return self._unlock(db, create_file=True)[0]

    def review_key(self, db):
        # A missing or mismatched key must prevent HA readiness, never create a pod-local one.
        _, key = self._unlock(db, create_file=False)
        return hmac.digest(key, b"usage-counter:review:v1", "sha256")

    def _unlock(self, db, *, create_file):
        probe = db.execute("SELECT value FROM b2_meta WHERE name='key'").fetchone()
        try:
            if probe is None:
                require(
                    not db.execute(
                        "SELECT 1 FROM b2_accounts UNION ALL SELECT 1 FROM storage_targets LIMIT 1"
                    ).fetchone(),
                    "storage.secret",
                )
            if create_file and probe is None and not os.path.lexists(self.path):
                # O_EXCL prevents replacing a key, including a dangling symbolic link.
                with open(self.path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as file:
                    file.write(secrets.token_bytes(32))
                    file.flush()
                    os.fsync(file.fileno())
            key = read_private(self.path, 32, owner_only=True)
            require(len(key) == 32, "storage.secret")
            cipher = AESGCM(key)
            if probe is None:
                nonce = secrets.token_bytes(12)
                marker = nonce + cipher.encrypt(nonce, b"", b"usage-counter:b2:key:v1")
                db.execute("INSERT INTO b2_meta VALUES ('key',%s)", (marker,))
            else:
                cipher.decrypt(probe[0][:12], probe[0][12:], b"usage-counter:b2:key:v1")
            return cipher, key
        except OSError, InvalidTag, ValueError:
            raise StorageError("storage.secret") from None

    def seal(self, db, purpose, value):
        nonce = secrets.token_bytes(12)
        plain = json.dumps(value, ensure_ascii=False).encode()
        return nonce + self.cipher(db).encrypt(nonce, plain, ("b2:v1:" + purpose).encode())

    def open(self, db, purpose, blob):
        try:
            return json.loads(self.cipher(db).decrypt(blob[:12], blob[12:], ("b2:v1:" + purpose).encode()))
        except InvalidTag, ValueError:
            raise StorageError("storage.secret") from None

    def account(self, db, account_id):
        row = db.execute("SELECT credentials FROM b2_accounts WHERE id=%s", (text(account_id),)).fetchone()
        require(row)
        return self.open(db, "account:" + account_id, row[0])

    def storage(self, db, row):
        return self.open(db, f"document-target:{row['id']}:{row['provider']}", row["config"])

    def password(self, db, job_id):
        row = db.execute("SELECT password FROM b2_jobs WHERE id=%s", (job_id,)).fetchone()
        require(row)
        return self.open(db, "job:" + job_id, row[0])


def target(job):
    # Preserve the schedule and last known success recorded by previous installations.
    labels = [job[key] for key in ("id", "region", "bucket", "prefix")]
    if job.get("storageId") and not job.get("legacyTarget"):
        labels.append(job["storageId"])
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


def _canonical_host(host):
    value = (host or "").lower()
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return value


def _s3_endpoint(config):
    endpoint = config.get("endpoint")
    if not endpoint:
        return "aws"
    url = urlsplit(endpoint)
    host = _canonical_host(url.hostname)
    port = url.port or 443
    if port == 443 and (host == "s3.amazonaws.com" or re.fullmatch(r"s3[.-][a-z0-9.-]+\.amazonaws\.com", host)):
        return "aws"
    return (host, port)


def _location(provider, config, prefix):
    """Match nested paths across aliases as well as jobs on the same destination."""
    base = ""
    if provider == "b2":
        group = (provider, config["bucket"])
    elif provider == "s3":
        group = (provider, _s3_endpoint(config), config["bucket"])
    elif provider == "webdav":
        url = urlsplit(config["endpoint"])
        group = (provider, _canonical_host(url.hostname), url.port or 443)
        base = unquote(url.path)
    elif provider == "sftp":
        group = (provider, config["host"], config["port"])
        base = config.get("directory", "")
    else:
        # Dropbox app tokens do not reveal a stable namespace without a network request.
        group = (provider,)
    return group, (base.rstrip("/") + "/" + prefix + "/").casefold()


def _disjoint(left, right):
    group, path = left
    other, candidate = right
    require(group != other or not (path.startswith(candidate) or candidate.startswith(path)), "storage.overlap")


def _storage(db, vault, provider):
    rows = db.execute(
        """SELECT t.id,t.provider,t.prefix,t.config,b.name AS bucket,b.account_id
                        FROM storage_targets t LEFT JOIN b2_buckets b ON b.id=t.bucket_id
                        WHERE t.provider=%s""",
        (provider,),
    )
    return {
        r["id"]: (
            {"bucket": r["bucket"], "accountId": r["account_id"]} if provider == "b2" else vault.storage(db, r),
            r["prefix"],
        )
        for r in rows
    }


def _job_location(job, targets):
    return _location(job["provider"], targets[job["storageId"]][0], job["prefix"])


def check_document_location(db, vault, provider, settings):
    location = _location(provider, settings, settings["prefix"])
    matching = [j for j in jobs(db) if j["provider"] == provider]
    if matching:
        targets = _storage(db, vault, provider)
        for job in matching:
            _disjoint(location, _job_location(job, targets))


def save_job(db, vault, values, current=None, *, legacy_target=False):
    require(not (values.keys() - (POLICY.keys() | {"id", "storageId", "prefix", "password"})))
    job = {**POLICY, **(current or {}), **values}
    job_id = text(job.get("id"), 64)
    require(JOB_ID.fullmatch(job_id))
    storage_id = text(job.get("storageId"))
    prefix = text(job.get("prefix"), 256)
    require(valid_prefix(prefix))
    if current:
        require(all(current[key] == job[key] for key in ("id", "storageId", "prefix")))
    selected = db.execute("SELECT provider,enabled FROM storage_targets WHERE id=%s", (storage_id,)).fetchone()
    require(selected)
    require(current or selected["enabled"], "storage.disabled")
    provider = selected["provider"]
    targets = _storage(db, vault, provider)
    settings = targets[storage_id][0]
    location = _location(provider, settings, prefix)
    for config, doc_prefix in targets.values():
        _disjoint(location, _location(provider, config, doc_prefix))
    others = jobs(db)
    require(current or len(others) < 64)
    for other in others:
        if current and other["id"] == job_id:
            continue
        require(other["id"] != job_id, "storage.overlap")
        if other["provider"] == provider:
            _disjoint(location, _job_location(other, targets))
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
        credentials = vault.account(db, settings["accountId"])[:2] if provider == "b2" else settings.values()
        require(
            len(password) >= 16 and len(set(password)) >= 4 and password not in credentials,
            "storage.jobPassword",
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
            """INSERT INTO b2_jobs(id,storage_id,prefix,password,interval_hours,keep_last,keep_daily,keep_weekly,
                      keep_monthly,auto_prune,legacy_target) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (job_id, storage_id, prefix, *params, legacy_target),
        )
    return job_id


def _legacy_storage(db, vault, bucket_id, name, pending=()):
    """Share an unambiguous active destination without switching accounts or paths."""
    targets = db.execute(
        """SELECT t.id,t.bucket_id,t.enabled,t.prefix FROM storage_targets t
           JOIN b2_buckets b ON b.id=t.bucket_id WHERE b.name=%s""",
        (name,),
    ).fetchall()
    # Bucket names are global. Reserve folders even under other credentials for the same bucket.
    prefixes = set(pending)
    prefixes.update(
        row[0]
        for row in db.execute(
            """SELECT j.prefix FROM b2_jobs j LEFT JOIN storage_targets t ON t.id=j.storage_id
               JOIN b2_buckets b ON b.id=COALESCE(j.bucket_id,t.bucket_id) WHERE b.name=%s""",
            (name,),
        )
    )
    for row in targets:
        for prefix in prefixes:
            _disjoint(_location("b2", {"bucket": name}, row["prefix"]), _location("b2", {"bucket": name}, prefix))
    eligible = [r["id"] for r in targets if r["bucket_id"] == bucket_id and r["enabled"]]
    if len(eligible) == 1:
        return eligible[0]

    prefixes.update(row["prefix"] for row in targets)
    occupied = {value.split("/", 1)[0].casefold() for value in prefixes}
    prefix = "usage-documents"
    if prefix in occupied:
        prefix = next(f"usage-documents-{i}" for i in count(2) if f"usage-documents-{i}" not in occupied)
    # Property managers can see storage names. Keep administrative bucket and account names private.
    names = {row[0] for row in db.execute("SELECT lower(name) FROM storage_targets")}
    label = next(f"Storage {i}" for i in count(1) if f"storage {i}" not in names)
    storage_id = uuid4().hex
    config = {"bucketId": bucket_id, "prefix": prefix}
    sealed = vault.seal(db, f"document-target:{storage_id}:b2", config)
    db.execute(
        """INSERT INTO storage_targets(id,name,provider,bucket_id,prefix,config,enabled)
           VALUES (%s,%s,'b2',%s,%s,%s,true)""",
        (storage_id, label, bucket_id, prefix, sealed),
    )
    return storage_id


def migrate_jobs(db, vault):
    """Convert direct bucket jobs once, inside the startup transaction holding the generation lock."""
    if db.execute(
        """SELECT attnotnull FROM pg_attribute WHERE attrelid='b2_jobs'::regclass
           AND attname='storage_id' AND NOT attisdropped"""
    ).fetchone()[0]:
        return
    for bucket_id, name in db.execute(
        """SELECT DISTINCT b.id,b.name FROM b2_jobs j JOIN b2_buckets b ON b.id=j.bucket_id ORDER BY b.id"""
    ):
        storage_id = _legacy_storage(db, vault, bucket_id, name)
        db.execute(
            "UPDATE b2_jobs SET storage_id=%s,bucket_id=NULL,legacy_target=true WHERE bucket_id=%s",
            (storage_id, bucket_id),
        )
    # Keep the nullable bucket column for existing host tools, but forbid new direct jobs.
    db.execute("ALTER TABLE b2_jobs ALTER COLUMN storage_id SET NOT NULL")


def import_legacy(db, vault, file):
    """Import trusted, administrator-mounted v4 configuration exactly once."""
    if not file or db.execute("SELECT 1 FROM b2_meta WHERE name='imported'").fetchone():
        return
    config = json.loads(read_private(file, 128 * 1024).decode("utf-8-sig"))
    require(isinstance(config, list) and 1 <= len(config) <= 64)
    accounts = {}
    buckets = {}
    pending = []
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
        pending.append((buckets[account_id, name], name, {**raw, "password": password}))
    destinations = {}
    for bucket_id, name, job in pending:
        if bucket_id not in destinations:
            reserved = [text(j.get("prefix"), 256) for _, bucket, j in pending if bucket == name]
            destinations[bucket_id] = _legacy_storage(db, vault, bucket_id, name, reserved)
        save_job(db, vault, {**job, "storageId": destinations[bucket_id]}, legacy_target=True)
    db.execute("INSERT INTO b2_meta VALUES ('imported',%s)", (b"1",))
