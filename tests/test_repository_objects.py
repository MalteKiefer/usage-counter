"""Exercise the same REST object semantics over all supported document providers."""

import hashlib
import json
import os
import shutil
from urllib.parse import parse_qs, urlsplit

import pytest

from backend import document_storage, repository_objects
from backend.b2_restic import Restic
from backend.repository_objects import Objects
from tests import test_document_storage as fixtures
from tests.test_b2_restic import JOB

S3 = fixtures.S3
sftp_server = fixtures.sftp_server
https_server = fixtures.https_server
PREFIX = "archives/usage.v1"
DATA = b"synthetic ciphertext"
ID = hashlib.sha256(DATA).hexdigest()
ITEM = "locks/" + ID
DROPBOX = {"provider": "dropbox", "accessToken": "fake-access"}


def _s3(files):
    def send(method, url, headers, body=None, **kwargs):
        request = urlsplit(url)
        assert headers["Authorization"].startswith("AWS4-HMAC-SHA256 ")
        assert request.netloc == "s3.example.test:8443"
        if request.query:
            assert method == "GET" and request.path == "/doc-store"
            query = parse_qs(request.query)
            assert query["list-type"] == ["2"] and query["delimiter"] == ["/"]
            prefix = query["prefix"][0]
            assert prefix.startswith(PREFIX + "/")
            items = "".join(
                f"<Contents><Key>{k}</Key><Size>{len(v)}</Size></Contents>"
                for k, v in files.copy().items()
                if k.startswith(prefix)
            )
            return (
                200,
                {},
                (
                    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                    f"<IsTruncated>false</IsTruncated>{items}</ListBucketResult>"
                ).encode(),
            )

        key = request.path.removeprefix("/doc-store/")
        assert key.startswith(PREFIX + "/")
        if method == "PUT":
            assert headers["if-none-match"] == "*"
            if key in files:
                return 412, {}, b""
            files[key] = body
            return 200, {}, b""
        if key not in files:
            return 404, {}, b""
        if method == "DELETE":
            files.pop(key)
            return 204, {}, b""
        return 200, {"Content-Length": str(len(files[key]))}, files[key] if method == "GET" else b""

    return send


def _dropbox(files):
    folders = set()

    def send(method, url, headers, body=None, **kwargs):
        assert method == "POST" and headers["Authorization"] == "Bearer fake-access"
        if "Dropbox-API-Arg" in headers:
            assert urlsplit(url).hostname == "content.dropboxapi.com"
            args = json.loads(headers["Dropbox-API-Arg"])
        else:
            assert urlsplit(url).hostname == "api.dropboxapi.com"
            args = json.loads(body)
        path = args["path"]
        assert path == "/archives" or path.startswith("/" + PREFIX)
        operation = url.rsplit("/", 1)[1]

        def json_ok(value):
            return 200, {}, json.dumps(value).encode()

        def metadata(key):
            return {".tag": "file", "name": key.rsplit("/", 1)[1], "size": len(files[key]), "rev": "fixture"}

        if operation == "create_folder_v2":
            if path in folders:
                return 409, {}, b'{"error_summary":"path/conflict/folder/..."}'
            folders.add(path)
            return json_ok({})
        if operation == "upload":
            assert args["mode"] == "add" and not args["autorename"] and args["strict_conflict"]
            assert path.rsplit("/", 1)[0] in folders
            if path in files:
                return 409, {}, b'{"error_summary":"path/conflict/file/..."}'
            files[path] = body
            return json_ok(metadata(path))
        if operation == "list_folder" and path in folders:
            entries = [metadata(key) for key in list(files) if key.startswith(path + "/")]
            return json_ok({"entries": entries, "has_more": False, "cursor": "x"})
        if path not in files:
            return 409, {}, b'{"error_summary":"path/not_found/..."}'
        if operation == "download":
            return 200, {}, files[path]
        if operation == "get_metadata":
            return json_ok(metadata(path))
        assert operation == "delete_v2" and args.get("parent_rev") == "fixture"
        files.pop(path)
        return json_ok({})

    return send


def _dav(files, base):
    dirs = {base + "/"}

    def props(key):
        return (
            f"<d:response><d:href>{key}</d:href><d:propstat><d:prop><d:resourcetype/>"
            f"<d:getcontentlength>{len(files[key])}</d:getcontentlength>"
            '<d:getetag>"fixture"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status>'
            "</d:propstat></d:response>"
        )

    def respond(handler, data):
        method, path = handler.command, handler.path
        assert path == base + "/archives/" or path.startswith(base + "/" + PREFIX + "/")
        raw = b""
        if method == "MKCOL":
            status = 405 if path in dirs else 201
            dirs.add(path)
        elif method == "PUT":
            assert handler.headers["If-None-Match"] == "*"
            assert path.rsplit("/", 1)[0] + "/" in dirs
            status = 412 if path in files else 201
            files.setdefault(path, data)
        elif method == "PROPFIND" and (path in files or path in dirs):
            status = 207
            if handler.headers["Depth"] == "1":
                rows = (
                    f"<d:response><d:href>{path}</d:href><d:propstat><d:prop>"
                    "<d:resourcetype><d:collection/></d:resourcetype></d:prop>"
                    "<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
                )
                rows += "".join(props(k) for k in list(files) if k.startswith(path))
            else:
                rows = props(path)
            raw = f'<d:multistatus xmlns:d="DAV:">{rows}</d:multistatus>'.encode()
        elif path not in files:
            status = 404
        elif method == "DELETE":
            assert handler.headers["If-Match"] == '"fixture"'
            files.pop(path)
            status = 204
        else:
            status = 200
            raw = files[path]
        handler.send_response(status)
        handler.send_header("Content-Length", str(len(raw)))
        handler.end_headers()
        if method != "HEAD":
            handler.wfile.write(raw)

    return respond


@pytest.fixture(params=["s3", "dropbox", "webdav", "sftp"])
def store(request, monkeypatch):
    if request.param == "sftp":
        cfg, files, *_ = request.getfixturevalue("sftp_server")
        return Objects(cfg, PREFIX)
    files = {}
    if request.param == "webdav":
        cfg, server, _ = request.getfixturevalue("https_server")
        server.respond = _dav(files, urlsplit(cfg["endpoint"]).path.rstrip("/"))
    else:
        cfg = S3 if request.param == "s3" else DROPBOX
        send = _s3 if request.param == "s3" else _dropbox
        monkeypatch.setattr(document_storage, "_response", send(files))
    return Objects(cfg, PREFIX)


def test_scoped_restic_objects(store):
    assert store.list("keys") == []
    for fn in (store.size, store.get):
        with pytest.raises(FileNotFoundError):
            fn("config")
    store.put("config", b"fixture")
    assert store.size("config") == 7
    store.put(ITEM, DATA)
    with pytest.raises(FileExistsError):
        store.put(ITEM, b"unrelated data")
    assert store.get(ITEM) == DATA
    assert store.list("locks") == [{"name": ID, "size": len(DATA)}]
    store.delete(ITEM)
    assert store.list("locks") == []


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_restic_provider_roundtrip(store, tmp_path):
    source = tmp_path / "source"
    source.mkdir(mode=0o700)
    original = source / "usage.db"
    original.touch(mode=0o600)
    original.write_bytes(b"synthetic private ledger")
    restored = tmp_path / "restored"
    restored.mkdir(mode=0o700)
    cli = Restic(JOB, None, None, "synthetic repository password", objects=store)
    cli.env["PATH"] = os.environ["PATH"]
    cli.init()
    snap = cli.backup(source)
    cli.check(full=True)
    cli.restore(snap, restored)
    assert (restored / "usage.db").read_bytes() == original.read_bytes()


def test_names_and_deletes_are_narrowly_scoped(monkeypatch):
    monkeypatch.setattr(document_storage, "_response", lambda *a, **k: pytest.fail("provider call"))
    for prefix in ("", "../foreign", "/outside", "usage-documents", "USAGE-documents/backup", "bad//prefix"):
        with pytest.raises(OSError):
            Objects(S3, prefix)
    store = Objects(S3, PREFIX)
    for path in (
        "keys/" + ID,
        "config",
        "metadata/" + ID,
        "data/../config",
        "snapshots/" + ID + "/child",
        "locks/" + ID.upper(),
        "data/" + ID[:32] + ".bin",
        "../foreign",
    ):
        with pytest.raises(OSError):
            store.delete(path)
    with pytest.raises(OSError):
        store.list("../")
    monkeypatch.setattr(repository_objects, "MAX_BLOB", 8)
    with pytest.raises(OSError):
        store.put(ITEM, DATA)


def test_corrupt_readback_and_invalid_listing_are_not_silent(monkeypatch):
    store = Objects(S3, PREFIX)
    monkeypatch.setattr(document_storage, "_response", lambda *a, **k: (200, {}, b"wrong"))
    with pytest.raises(OSError, match="storage.unavailable"):
        store.put(ITEM, DATA)
    for xml in (
        b'<!DOCTYPE ListBucketResult [<!ENTITY x "123">]><ListBucketResult/>',
        b"<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>foreign/path</Key></Contents></ListBucketResult>",
        b"<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
    ):
        monkeypatch.setattr(document_storage, "_response", lambda *a, payload=xml, **k: (200, {}, payload))
        with pytest.raises(OSError, match="storage.unavailable"):
            store.list("locks")


def test_s3_signed_pagination(monkeypatch):
    calls = []

    def respond(method, url, headers, body, **opts):
        calls.append(urlsplit(url).query)
        first = len(calls) == 1
        item = ID if first else "c" * 64
        token = "<NextContinuationToken>ab/=+</NextContinuationToken>" if first else ""
        return (
            200,
            {},
            (
                f"<ListBucketResult><IsTruncated>{str(first).lower()}</IsTruncated>{token}"
                f"<Contents><Key>{PREFIX}/data/{item}</Key><Size>12</Size></Contents></ListBucketResult>"
            ).encode(),
        )

    monkeypatch.setattr(document_storage, "_response", respond)
    assert Objects(S3, PREFIX).list("data") == [{"name": ID, "size": 12}, {"name": "c" * 64, "size": 12}]
    expected = "delimiter=%2F&list-type=2&prefix=archives%2Fusage.v1%2Fdata%2F"
    assert calls == [expected, "continuation-token=ab%2F%3D%2B&" + expected]
    # Independent reference signatures from botocore S3SigV4Auth, including the encoded cursor.
    signatures = [
        document_storage._sign(S3, "GET", S3["endpoint"] + "/doc-store?" + query, None, "20260101T123000Z")
        for query in calls
    ]
    assert [headers["Authorization"].split("Signature=")[-1] for headers in signatures] == [
        "dc401ff4a1e44cf850abf5301a11b24042041657dc4c8c792755d4d284a740f7",
        "6c7fa381e4a9e2e0a714702781ca6861fd86df59423c4729c70df4d4c4400d3e",
    ]


def test_missing_s3_bucket_is_not_an_empty_repository(monkeypatch):
    monkeypatch.setattr(document_storage, "_response", lambda *a, **k: (404, {}, b""))
    with pytest.raises(OSError, match="storage.unavailable"):
        Objects(S3, PREFIX).list("data")


def test_never_delete_a_folder(monkeypatch):
    def respond(method, url, *args, **kwargs):
        if method == "PROPFIND":
            result = (
                f'<multistatus xmlns="DAV:"><response><href>{urlsplit(url).path}</href><propstat>'
                "<prop><resourcetype><collection/></resourcetype><getcontentlength>8</getcontentlength></prop>"
                "<status>HTTP/1.1 200 OK</status></propstat></response></multistatus>"
            )
            return 207, {}, result.encode()
        assert method == "POST" and url.endswith("/get_metadata")
        return 200, {}, b'{".tag":"folder","rev":"fixture"}'

    monkeypatch.setattr(document_storage, "_response", respond)
    for cfg in (DROPBOX, fixtures.DAV):
        with pytest.raises(OSError, match="storage.unavailable"):
            Objects(cfg, PREFIX).delete(ITEM)


def test_dropbox_cursor_and_redaction(monkeypatch):
    def respond(method, url, headers, body, **opts):
        if url.endswith("/continue"):
            assert json.loads(body) == {"cursor": "page"}
            return 200, {}, b'{"entries":[],"has_more":false}'
        return (
            200,
            {},
            json.dumps(
                {"entries": [{".tag": "file", "name": ID, "size": 10}], "has_more": True, "cursor": "page"}
            ).encode(),
        )

    monkeypatch.setattr(document_storage, "_response", respond)
    store = Objects(DROPBOX, PREFIX)
    assert store.list("index") == [{"name": ID, "size": 10}]
    monkeypatch.setattr(
        document_storage, "_response", lambda *a, **k: (409, {}, b'{"error_summary":"provider secret"}')
    )
    with pytest.raises(OSError, match="storage.unavailable") as exc:
        store.list("locks")
    assert "secret" not in str(exc.value)


def test_sftp_refuses_symlinked_provider_paths(sftp_server):
    cfg, _, _, symlinks, _ = sftp_server
    store = Objects(cfg, PREFIX)
    store.put(ITEM, DATA)
    for name in ("./archives", "./" + PREFIX + "/locks", "./" + PREFIX + "/" + ITEM):
        symlinks.add(name)
        for action in (store.get, store.delete):
            with pytest.raises(OSError):
                action(ITEM)
        symlinks.clear()
        assert store.get(ITEM) == DATA


def test_sftp_multichunk_pack(sftp_server):
    cfg, *_ = sftp_server
    store = Objects(cfg, PREFIX)
    pack = bytes(range(256)) * 4097
    name = "data/" + hashlib.sha256(pack).hexdigest()
    store.put(name, pack)
    assert store.get(name) == pack
