"""Exercise native B2 replication with synthetic encrypted objects, never a provider account."""

import hashlib
from urllib.parse import urlsplit

import pytest

from backend import document_storage
from scripts.external_backup import NativeB2

JOB = {
    "provider": "b2",
    "region": "eu-central-003",
    "bucket": "offline-bucket",
    "accountId": "fixture",
    "prefix": "archives/usage.v1",
}
PREFIX = JOB["prefix"] + "/"
DATA = b"synthetic ciphertext"
ID = hashlib.sha256(DATA).hexdigest()
PACK = "data/" + ID[:2] + "/" + ID


class Vault:
    def account(self, db, account_id):
        assert db is None and account_id == "fixture"
        return "fixture-key-id", "synthetic-application-key", None


def page(items, token=""):
    contents = "".join(f"<Contents><Key>{key}</Key><Size>{size}</Size></Contents>" for key, size in items)
    continuation = f"<NextContinuationToken>{token}</NextContinuationToken>" if token else ""
    return (
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
        f"<Prefix>{PREFIX}</Prefix><KeyCount>{len(items)}</KeyCount>{contents}"
        f"<IsTruncated>{str(bool(token)).lower()}</IsTruncated>{continuation}</ListBucketResult>"
    ).encode()


@pytest.fixture
def replies(monkeypatch):
    expected = []

    def respond(method, url, headers, body=None, **options):
        request = urlsplit(url)
        assert method == "GET" and body is None
        assert request.scheme == "https" and request.netloc == "s3.eu-central-003.backblazeb2.com"
        assert headers["Authorization"].startswith("AWS4-HMAC-SHA256 Credential=fixture-key-id/")
        assert expected, "Unexpected provider request"
        path, response = expected.pop(0)
        assert request.path + ("?" + request.query if request.query else "") == "/offline-bucket" + path
        return 200, {}, response

    monkeypatch.setattr(document_storage, "_response", respond)
    yield expected
    assert not expected


QUERY = "list-type=2&prefix=archives%2Fusage.v1%2F"
NEXT = "?continuation-token=ab%2F%3D%2B&" + QUERY


def test_native_b2_get_only_paged_inventory_and_sharded_packs(replies):
    store = NativeB2(JOB, Vault(), None)
    paths = ["keys/" + ID, "snapshots/" + ID, "index/" + ID, PACK]
    replies.extend(
        [
            ("?" + QUERY, page([(PREFIX + "config", 7), (PREFIX + PACK, len(DATA))], "ab/=+")),
            (NEXT, page([(PREFIX + path, len(DATA)) for path in paths[:-1]])),
            ("/" + PREFIX + "config", b"fixture"),
            ("/" + PREFIX + PACK, DATA),
        ]
    )
    assert store.inventory() == dict.fromkeys(paths, len(DATA))
    assert store.get("config") == b"fixture"
    assert store.get(PACK) == DATA


@pytest.mark.parametrize(
    "name",
    ["locks/" + ID, "data/" + ID, "data/zz/" + ID, "data/00/" + ID, "../config", "config/", "index/" + ID.upper()],
)
def test_native_b2_rejects_locks_and_abnormal_names(name, replies):
    store = NativeB2(JOB, Vault(), None)
    with pytest.raises(OSError):
        store.get(name)
    replies.append(("?" + QUERY, page([(PREFIX + "config", 1), (PREFIX + name, 12)])))
    with pytest.raises(OSError):
        store.inventory()


@pytest.mark.parametrize(
    "items",
    [
        [],
        [(PREFIX + "config", 0)],
        [(PREFIX + "config", 3), ("other/" + PACK, 8)],
        [(PREFIX + "config", 3), (PREFIX + PACK, 2**30)],
        [(PREFIX + "config", 3), (PREFIX + PACK, 12), (PREFIX + PACK, 12)],
    ],
)
def test_native_b2_fails_closed_on_invalid_inventories(items, replies):
    replies.append(("?" + QUERY, page(items)))
    with pytest.raises(OSError):
        NativeB2(JOB, Vault(), None).inventory()


def test_native_b2_rejects_cursor_loops(replies):
    replies.extend([("?" + QUERY, page([(PREFIX + "config", 3)], "ab/=+")), (NEXT, page([], "ab/=+"))])
    with pytest.raises(OSError):
        NativeB2(JOB, Vault(), None).inventory()


def test_native_b2_rejects_invalid_jobs_before_vault_access(replies):
    for change in ({"provider": "s3"}, {"region": "eu.test"}, {"bucket": "../bucket"}, {"prefix": "a/../b"}):
        with pytest.raises(OSError):
            NativeB2({**JOB, **change}, None, None)
