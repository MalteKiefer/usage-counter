"""Private loopback fixtures, no provider accounts, cloud storage or host credentials."""

import base64
import io
import json
import os
import socket
import socketserver
import ssl
import stat
import threading
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from backend import document_storage as storage
from backend.core import ApiError

KEY = "a" * 32 + ".bin"
DATA = b"encrypted archive"
S3 = {
    "provider": "s3",
    "endpoint": "https://s3.example.test:8443",
    "bucket": "doc-store",
    "accessKeyId": "test-access",
    "secretAccessKey": "offline-secret",
    "sessionToken": "temporary-token",
    "region": "eu-central-1",
}
DAV = {
    "provider": "webdav",
    "endpoint": "https://dav.example.test/remote.php/dav/files/demo/",
    "username": "demo",
    "password": "offline-password",
}
SFTP = {
    "provider": "sftp",
    "host": "files.example.test",
    "username": "demo",
    "password": "offline-password",
    "hostKey": "SHA256:" + "a" * 43,
}


@pytest.mark.parametrize(
    "endpoint",
    [
        "http://example.test",
        "https://localhost/",
        "https://dav.local/",
        "https://127.1/",
        "https://[::1]/",
        "https://[fec0::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://169.254.169.254/",
        "https://10.1.2.3",
        "https://203.0.113.1",
        "https://user@example.test/",
        "https://example.test:22",
        "https://example.test/#secret",
        "https://example.test/?q=1",
        "https://example.test/%2e%2e/x",
        "https://example.test/%252e%252e",
        "https://example.test/abc%2Fdef",
    ],
)
def test_http_target_must_be_public_and_canonical(endpoint):
    with pytest.raises(ApiError, match="storage.invalid"):
        storage.validate_config({**DAV, "endpoint": endpoint})


def test_dns_rebinding_records_are_rejected(monkeypatch):
    def records(*args, **kwargs):
        return [(socket.AF_INET, 1, 0, "", (ip, 443)) for ip in ("1.1.1.1", "127.0.0.1")]

    monkeypatch.setattr(socket, "getaddrinfo", records)
    for config in [DAV, SFTP, S3]:
        with pytest.raises(ApiError, match="storage.invalid"):
            storage.test_storage(config)


def test_destination_cannot_override_trusted_targets_or_generate_remote_paths(monkeypatch):
    monkeypatch.setattr(storage, "_http", lambda *a, **k: pytest.fail("unexpected request"))
    for config in (
        {**S3, "provider": "b2", "region": "us-west-004"},
        {**S3, "bucket": "a/b"},
        {**S3, "region": "foo.example.test"},
        {**S3, "endpoint": "https://s3.example.test/custom"},
        {**S3, "prefix": "../backup"},
        {**SFTP, "directory": "/docs/../other"},
        {**SFTP, "hostKey": "accept-anything"},
        {**SFTP, "port": "22"},
        {"provider": "dropbox", "refreshToken": "without-client"},
        {"provider": "dropbox", "accessToken": "abc", "endpoint": DAV["endpoint"]},
    ):
        with pytest.raises(ApiError, match="storage.invalid"):
            storage.validate_config(config)
    for invalid in ("../" + KEY, "/abc", KEY + "\n", "docs/" + KEY, None, ""):
        with pytest.raises(ApiError, match="storage.invalid"):
            storage.put(S3, invalid, DATA)


def test_backblaze_endpoints_require_a_registered_bucket():
    with pytest.raises(ApiError, match="storage.invalid"):
        storage.validate_config(S3 | {"endpoint": "https://s3.us-east-005.backblazeb2.com"})


def test_signatures_match_aws_sdk():
    # Generated independently using botocore S3SigV4Auth and these public fixture values.
    for method, signature in {
        "PUT": "b2ac47b7fdff0e6b218b55746f269eadf2a7ad41a623e24e594c57fbff012d34",
        "GET": "460236e2163b6b8ca8d0f54ebe8f0b3d6005a824faa88159e1c42f1db782c749",
        "HEAD": "b6ced87a06a330c7b657afc8e4d1848d7d143795694b2bf5d49371d47b32a66d",
    }.items():
        url = S3["endpoint"] + "/doc-store" + ("/usage-documents/" + KEY if method != "HEAD" else "")
        headers = storage._sign(S3, method, url, DATA if method == "PUT" else None, "20260101T123000Z")
        assert headers["Authorization"].endswith("Signature=" + signature)


def test_s3_b2_verified_put_and_test(monkeypatch):
    calls = []

    def provider(method, url, headers, body=None, **options):
        assert headers["Authorization"].startswith("AWS4-HMAC-SHA256 ")
        assert S3["secretAccessKey"] not in str(headers)
        calls.append((method, url))
        if method == "PUT":
            assert body == DATA
            if urlsplit(url).hostname == "s3.us-west-004.backblazeb2.com":
                assert "if-none-match" not in headers
            else:
                assert headers["if-none-match"] == "*"
        if method == "HEAD" and url.endswith(KEY):
            assert options["accepted"] == (404,)
        return DATA if method == "GET" else b""

    monkeypatch.setattr(storage, "_http", provider)
    b2 = {
        "provider": "b2",
        "region": "us-west-004",
        "bucket": "docs-bucket",
        "accessKeyId": "demo",
        "secretAccessKey": "offline-secret",
    }
    for config, base in [
        (S3, S3["endpoint"] + "/doc-store"),
        (b2, "https://s3.us-west-004.backblazeb2.com/docs-bucket"),
    ]:
        calls.clear()
        storage.test_storage(config)
        storage.put(config, KEY, DATA)
        path = base + "/usage-documents/" + KEY
        missing_probe = [("HEAD", path)] if config == b2 else []
        assert calls == [("HEAD", base), *missing_probe, ("PUT", path), ("GET", path)]


def test_dropbox_refresh_and_content_api(monkeypatch):
    calls = []

    def provider(method, url, headers, body=None, **options):
        calls.append(url.rsplit("/", 1)[1])
        assert method == "POST"
        if url == "https://api.dropboxapi.com/oauth2/token":
            assert body == b"grant_type=refresh_token&refresh_token=offline"
            assert headers["Authorization"].startswith("Basic ")
            return b'{"access_token":"synthetic"}'
        assert headers["Authorization"] == "Bearer synthetic"
        if url.endswith("/get_current_account"):
            return b'{"account_id":"demo"}'
        assert url.startswith("https://content.dropboxapi.com/2/files/")
        args = json.loads(headers["Dropbox-API-Arg"])
        assert args["path"] == "/usage-documents/" + KEY
        if url.endswith("/upload"):
            assert body == DATA and args["mode"] == "add" and args["strict_conflict"] and not args["autorename"]
        return DATA if url.endswith("/download") else b""

    monkeypatch.setattr(storage, "_http", provider)
    storage.test_storage({"provider": "dropbox", "accessToken": "synthetic"})
    storage.put(
        {"provider": "dropbox", "appKey": "demo", "appSecret": "test", "refreshToken": "offline"}, KEY, DATA
    )
    assert calls == ["get_current_account", "token", "upload", "token", "download"]


def test_reads_are_bounded_and_writes_are_verified(monkeypatch):
    for returned in (b"", b"x" * len(DATA), DATA + b"x"):
        monkeypatch.setattr(storage, "_http", lambda *args, result=returned, **kwargs: result)
        with pytest.raises(ApiError, match="storage.integrity"):
            storage.put(S3, KEY, DATA)


@pytest.fixture
def https_server(tmp_path, monkeypatch):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "dav.example.test")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("dav.example.test")]), critical=False)
        .sign(key, hashes.SHA256())
    )
    pem = cert.public_bytes(serialization.Encoding.PEM)
    server_pem = tmp_path / "loopback.pem"
    server_pem.write_bytes(
        pem
        + key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    server_tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    server_tls.minimum_version = ssl.TLSVersion.TLSv1_2
    server_tls.load_cert_chain(server_pem)
    calls = []

    class Dav(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def request_fixture(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            calls.append((self.command, self.path, self.headers, data))
            if hasattr(self.server, "respond"):
                return self.server.respond(self, data)
            status = {"PROPFIND": 207, "MKCOL": 405, "PUT": 201, "GET": 200}[self.command]
            self.send_response(self.server.code or status)
            if self.server.code == 302:
                self.send_header("Location", "https://dav.example.test/stolen")
            self.end_headers()
            if self.command == "GET":
                self.wfile.write(DATA)

        do_PROPFIND = do_MKCOL = do_PUT = do_GET = do_HEAD = do_DELETE = request_fixture

    with ThreadingHTTPServer(("127.0.0.1", 0), Dav) as server:
        server.socket = server_tls.wrap_socket(server.socket, server_side=True)
        server.code = None
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        monkeypatch.setattr(storage, "_resolve", lambda host, port: "127.0.0.1")
        monkeypatch.setattr(
            ssl.SSLContext,
            "load_default_certs",
            lambda ctx, purpose: ctx.load_verify_locations(cadata=pem.decode()),
        )
        try:
            yield (
                {**DAV, "endpoint": DAV["endpoint"].replace(".test/", f".test:{server.server_port}/")},
                server,
                calls,
            )
        finally:
            server.shutdown()
            worker.join()


def test_webdav_pinned_tls_and_auth(https_server):
    config, server, calls = https_server
    storage.test_storage(config)
    storage.put(config, KEY, DATA)
    assert [row[0] for row in calls] == ["PROPFIND", "MKCOL", "PUT", "GET"]
    for method, path, headers, data in calls:
        assert headers.get_all("Host") == [f"dav.example.test:{server.server_port}"]
        assert headers["Authorization"] == "Basic " + base64.b64encode(b"demo:offline-password").decode()
        if method == "PUT":
            assert path == "/remote.php/dav/files/demo/usage-documents/" + KEY
            assert headers["If-None-Match"] == "*" and data == DATA
    with pytest.raises(ApiError, match="storage.integrity"):
        storage.get(config, KEY, len(DATA) - 1)
    with pytest.raises(ApiError, match="storage.unavailable"):
        storage.test_storage({**config, "endpoint": config["endpoint"].replace("dav.example", "other.example")})
    server.code = 302
    before = len(calls)
    with pytest.raises(ApiError, match="storage.unavailable"):
        storage.test_storage(config)
    assert len(calls) == before + 1
    server.code = 403
    with pytest.raises(ApiError, match="storage.auth"):
        storage.test_storage(config)


@pytest.fixture
def sftp_server(monkeypatch):
    """Real password and host key handshake, in-memory SFTP namespace."""
    import paramiko

    logins = []
    server_key = paramiko.ECDSAKey.generate()
    folders = {"."}
    files = {}
    symlinks = set()

    class Server(paramiko.ServerInterface):
        def check_auth_password(self, username, password):
            logins.append(username)
            if username == SFTP["username"] and password == SFTP["password"]:
                return paramiko.AUTH_SUCCESSFUL
            return paramiko.AUTH_FAILED

        def check_channel_request(self, kind, chanid):
            return (
                paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED
            )

    class Files(paramiko.SFTPServerInterface):
        def lstat(self, path):
            item = paramiko.SFTPAttributes()
            item.filename = path.rsplit("/", 1)[-1]
            if path in symlinks:
                item.st_mode = stat.S_IFLNK
            elif path in folders:
                item.st_mode = stat.S_IFDIR
            elif path in files:
                item.st_mode = stat.S_IFREG
                item.st_size = len(files[path].getvalue())
            else:
                return paramiko.SFTP_NO_SUCH_FILE
            return item

        stat = lstat

        def list_folder(self, path):
            return [self.lstat(p) for p in list(files) if p.rsplit("/", 1)[0] == path]

        def mkdir(self, path, attr):
            assert attr.st_mode == 0o700
            if path.rsplit("/", 1)[0] not in folders:
                return paramiko.SFTP_NO_SUCH_FILE
            folders.add(path)
            return paramiko.SFTP_OK

        def open(self, path, flags, attr):
            handle = paramiko.SFTPHandle(flags)
            if flags & os.O_CREAT:
                if not flags & os.O_EXCL or flags & os.O_TRUNC or path in files:
                    return paramiko.SFTP_FAILURE
                if path.rsplit("/", 1)[0] not in folders:
                    return paramiko.SFTP_NO_SUCH_FILE
                files[path] = io.BytesIO()
                handle.writefile = files[path]
                handle.close = lambda: None
            elif path in files:
                handle.readfile = io.BytesIO(files[path].getvalue())
            else:
                return paramiko.SFTP_NO_SUCH_FILE
            return handle

        def remove(self, path):
            return paramiko.SFTP_OK if files.pop(path, None) is not None else paramiko.SFTP_NO_SUCH_FILE

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            with paramiko.Transport(self.request) as server:
                server.add_server_key(server_key)
                server.set_subsystem_handler("sftp", paramiko.SFTPServer, Files)
                server.start_server(server=Server())
                server.join(timeout=30)

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as listener:
        worker = threading.Thread(target=listener.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        monkeypatch.setattr(storage, "_resolve", lambda host, port: "127.0.0.1")
        config = {**SFTP, "port": listener.server_address[1], "hostKey": server_key.fingerprint}
        try:
            yield config, files, folders, symlinks, logins
        finally:
            listener.shutdown()
            worker.join()


def test_sftp_host_key_pin_before_authentication_and_exclusive_write(sftp_server):
    config, files, folders, symlinks, logins = sftp_server
    with pytest.raises(ApiError, match="storage.auth"):
        storage.test_storage({**config, "hostKey": SFTP["hostKey"]})
    assert not logins
    with pytest.raises(ApiError, match="storage.auth"):
        storage.test_storage({**config, "password": "wrong"})
    storage.test_storage(config)
    assert not files and folders == {"."}
    storage.put(config, KEY, DATA)
    assert files["./usage-documents/" + KEY].getvalue() == DATA
    with pytest.raises(ApiError):
        storage.put(config, KEY, b"different ciphertext")
    assert storage.get(config, KEY, len(DATA)) == DATA
    symlinks.add("./usage-documents")
    with pytest.raises(ApiError):
        storage.get(config, KEY, len(DATA))


def test_endpoint_canonicalization_overlap_aliases_and_sftp_merge():
    from backend import storage_config, storage_targets

    assert storage._endpoint("https://s3.example.test:0443", False) == "https://s3.example.test"
    assert storage._endpoint("https://[2606:4700:4700::0001]/dav", True) == "https://[2606:4700:4700::1]/dav"
    aws_implicit = storage_config._location("s3", {"bucket": "demo"}, "docs")
    aws_explicit = storage_config._location(
        "s3", {"bucket": "demo", "endpoint": "https://s3.eu-central-1.amazonaws.com"}, "docs/sub"
    )
    with pytest.raises(storage_config.StorageError, match="storage.overlap"):
        storage_config._disjoint(aws_implicit, aws_explicit)
    v6_a = storage_config._location("webdav", {"endpoint": "https://[2606:4700:4700::1]/dav"}, "docs")
    v6_b = storage_config._location("webdav", {"endpoint": "https://[2606:4700:4700::0001]/dav"}, "docs/sub")
    with pytest.raises(storage_config.StorageError, match="storage.overlap"):
        storage_config._disjoint(v6_a, v6_b)
    previous = storage.validate_config(SFTP)
    merged = storage_targets._merge(
        previous,
        {"host": SFTP["host"], "hostKey": SFTP["hostKey"], "username": SFTP["username"], "prefix": "other"},
        "sftp",
    )
    assert merged["password"] == SFTP["password"]
