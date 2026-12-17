"""Private loopback fixtures, no provider accounts, cloud storage or host credentials."""

import asyncio
import base64
import json
import socket
import ssl
import threading
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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
            if "backblazeb2.com" in url:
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
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(server_pem)
    calls = []

    class Dav(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def request_fixture(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            calls.append((self.command, self.path, self.headers, data))
            status = {"PROPFIND": 207, "MKCOL": 405, "PUT": 201, "GET": 200}[self.command]
            self.send_response(self.server.code or status)
            if self.server.code == 302:
                self.send_header("Location", "https://dav.example.test/stolen")
            self.end_headers()
            if self.command == "GET":
                self.wfile.write(DATA)

        do_PROPFIND = do_MKCOL = do_PUT = do_GET = request_fixture

    with ThreadingHTTPServer(("127.0.0.1", 0), Dav) as server:
        server.socket = server_tls.wrap_socket(server.socket, server_side=True)
        server.code = None
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        monkeypatch.setattr(storage, "_resolve", lambda host, port: "127.0.0.1")
        monkeypatch.setattr(
            ssl.SSLContext, "load_default_certs", lambda ctx: ctx.load_verify_locations(cadata=pem.decode())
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


def test_sftp_host_key_pin_before_authentication_and_exclusive_write(tmp_path, monkeypatch):
    import asyncssh

    logins = []

    class Server(asyncssh.SSHServer):
        def password_auth_supported(self):
            return True

        def validate_password(self, username, password):
            logins.append(username)
            return username == SFTP["username"] and password == SFTP["password"]

    async def run():
        server_key = asyncssh.generate_private_key("ssh-ed25519")
        async with asyncssh.listen(
            "127.0.0.1",
            0,
            server_factory=Server,
            server_host_keys=[server_key],
            sftp_factory=lambda chan: asyncssh.SFTPServer(chan, chroot=bytes(tmp_path)),
        ) as server:
            config = {**SFTP, "port": server.get_port()}
            with pytest.raises(ApiError, match="storage.auth"):
                await asyncio.to_thread(storage.test_storage, config)
            assert not logins
            config["hostKey"] = server_key.get_fingerprint("sha256")
            await asyncio.to_thread(storage.test_storage, config)
            assert not list(tmp_path.iterdir())
            await asyncio.to_thread(storage.put, config, KEY, DATA)
            assert (tmp_path / "usage-documents" / KEY).read_bytes() == DATA
            with pytest.raises(ApiError):
                await asyncio.to_thread(storage.put, config, KEY, b"different ciphertext")
            assert await asyncio.to_thread(storage.get, config, KEY, len(DATA)) == DATA

    monkeypatch.setattr(storage, "_resolve", lambda host, port: "127.0.0.1")
    asyncio.run(run())
