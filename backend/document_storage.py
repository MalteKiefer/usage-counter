"""Write encrypted documents under random object names. No delete, overwrite or list API."""

import base64
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import posixpath
import re
import socket
import ssl
import stat
import threading
from contextlib import contextmanager
from datetime import UTC, datetime
from urllib.parse import quote, unquote, urlencode, urlsplit

from .core import fail
from .storage_config import REGION, valid_bucket

_KEY = re.compile(r"[a-f0-9]{32}\.bin")
_HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_S3 = {"bucket", "region", "accessKeyId", "secretAccessKey"}
_FIELDS = {
    "b2": (_S3, set()),
    "s3": (_S3, {"endpoint", "sessionToken"}),
    "dropbox": (set(), {"accessToken", "appKey", "appSecret", "refreshToken"}),
    "sftp": ({"host", "username", "password", "hostKey"}, {"directory", "port"}),
    "webdav": ({"endpoint", "username", "password"}, set()),
}
_META_LIMIT = 128 * 1024

# Never forward remote SSH banners or library diagnostics into the application log.
_ssh_log = logging.getLogger("usage.storage.ssh")
_ssh_log.addHandler(logging.NullHandler())
_ssh_log.propagate = False


def _require(condition):
    if not condition:
        fail(422, "storage.invalid")


def _public_address(value):
    address = ipaddress.ip_address(value)
    _require(address.is_global and not address.is_multicast and not address.is_reserved)
    if address.version == 6:
        _require(
            not address.is_site_local
            and address.ipv4_mapped is None
            and not address.sixtofour
            and not address.teredo
        )
    return str(address)


def _host(host):
    _require(host and len(host) <= 253 and "%" not in host)
    try:
        return _public_address(host)
    except ValueError:
        # Reject numeric aliases, search domains and local host names before resolution.
        host = host.lower()
        _require(
            "." in host
            and not host.endswith((".localhost", ".local", ".internal", ".home.arpa"))
            and not host.split(".")[-1].isdigit()
            and all(_HOST_LABEL.fullmatch(label) for label in host.split("."))
        )
        return host


def _resolve(host, port):
    # Pin the socket to a vetted address. Never resolve a user host again at connect time.
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    ips = [_public_address(item[4][0]) for item in addresses]
    if not ips:
        fail(502, "storage.unavailable")
    return ips[0]


def _endpoint(value, allow_path):
    try:
        url = urlsplit(value)
        port = url.port
        hostname = url.hostname
    except ValueError:
        fail(422, "storage.invalid")
    _require(
        url.scheme == "https"
        and hostname
        and url.username is None
        and not url.netloc.endswith(":")
        and value.strip() == value
        and not any(char in value for char in "\\?#")
        and (port is None or port == 443 or port >= 1024)
    )
    host = _host(hostname)
    netloc = f"[{host}]" if ":" in host else host
    if port is not None and port != 443:
        netloc = f"{netloc}:{port}"
    path = url.path.removesuffix("/")
    _require(not path or allow_path)
    parts = [unquote(part) for part in path.split("/")[1:]]
    _require(
        all(
            part and part.isprintable() and part not in {".", ".."} and not set(part) & set("/\\%")
            for part in parts
        )
    )
    return f"https://{netloc}" + "".join("/" + quote(part, safe="@") for part in parts)


def validate_config(config):
    """Validate a resolved destination, including credentials, before storage or use."""
    _require(isinstance(config, dict))
    provider = config.get("provider")
    _require(isinstance(provider, str) and provider in _FIELDS)
    required, optional = _FIELDS[provider]
    _require(required <= config.keys() <= required | optional | {"prefix", "provider"})
    cfg = {"prefix": "usage-documents", **config}
    for key, value in cfg.items():
        if key == "port":
            _require(type(value) is int and (value == 22 or 1024 <= value <= 65535))
        else:
            _require(isinstance(value, str) and 0 < len(value) <= 4096 and value.isprintable())
    _require(len(cfg["prefix"]) <= 200 and re.fullmatch(r"[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+){0,7}", cfg["prefix"]))
    if provider in ("s3", "b2"):
        bucket = cfg["bucket"]
        if provider == "b2":
            _require(valid_bucket(bucket) and REGION.fullmatch(cfg["region"]))
        else:
            _require(
                re.fullmatch("[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket)
                and ".." not in bucket
                and not (bucket.count(".") == 3 and all(part.isdecimal() for part in bucket.split(".")))
            )
            _require(re.fullmatch("[a-z0-9][a-z0-9-]{0,62}", cfg["region"]))
            if "endpoint" in cfg:
                cfg["endpoint"] = _endpoint(cfg["endpoint"], False)
                # Backblaze destinations must go through the registered bucket and prefix checks.
                _require(not urlsplit(cfg["endpoint"]).hostname.endswith(".backblazeb2.com"))
        _require(re.fullmatch("[a-zA-Z0-9_+=.@-]+", cfg["accessKeyId"]))
        _require("sessionToken" not in cfg or re.fullmatch("[!-~]+", cfg["sessionToken"]))
    elif provider == "webdav":
        cfg["endpoint"] = _endpoint(cfg["endpoint"], True)
        _require(":" not in cfg["username"])
    elif provider == "dropbox":
        _require(cfg.keys() & optional in ({"accessToken"}, {"appKey", "appSecret", "refreshToken"}))
        _require(all(re.fullmatch("[!-~]+", cfg[k]) for k in cfg.keys() & optional))
    elif provider == "sftp":
        cfg["host"] = _host(cfg["host"])
        cfg.setdefault("port", 22)
        _require(re.fullmatch(r"SHA256:[a-zA-Z0-9+/]{43}", cfg["hostKey"]))
        if "directory" in cfg:
            directory = cfg["directory"].removesuffix("/") or "/"
            _require(
                directory.startswith("/")
                and not directory.startswith("//")
                and posixpath.normpath(directory) == directory
            )
            cfg["directory"] = directory
    return cfg


def _auth(username, password):
    return "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()


def _response(method, url, headers, body=None, *, limit=_META_LIMIT):
    """Single request over verified TLS. No redirects, proxies, cookies or response logging."""
    target = urlsplit(url)
    port = target.port or 443
    ip = _resolve(target.hostname, port)
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    client = http.client.HTTPSConnection(target.hostname, port, timeout=12, context=context)
    client.auto_open = False
    try:
        with socket.socket(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(12)
            sock.connect((ip, port))
            client.sock = context.wrap_socket(sock, server_hostname=target.hostname)
            uri = target.path + ("?" + target.query if target.query else "")
            client.request(method, uri, body, {**headers, "host": target.netloc})
            with client.getresponse() as response:
                if response.status in (401, 403):
                    fail(502, "storage.auth")
                result = response.read(limit + 1)
                if len(result) > limit or response.length:
                    fail(502, "storage.integrity")
                return response.status, response.headers, result
    finally:
        client.close()


def _http(method, url, headers, body=None, *, limit=_META_LIMIT, accepted=(200,)):
    status, _, result = _response(method, url, headers, body, limit=limit)
    if status not in accepted:
        fail(502, "storage.unavailable")
    return result


def _sign(cfg, method, url, body, now):
    """AWS Signature Version 4 for S3 paths made exclusively from unreserved characters."""
    target = urlsplit(url)
    day = now[:8]
    region = cfg["region"]
    scope = f"{day}/{region}/s3/aws4_request"
    digest = hashlib.sha256(body or b"").hexdigest()
    headers = {"host": target.netloc, "x-amz-content-sha256": digest, "x-amz-date": now}
    if "sessionToken" in cfg:
        headers["x-amz-security-token"] = cfg["sessionToken"]
    if body is not None and cfg["provider"] != "b2":
        headers["if-none-match"] = "*"
    names = ";".join(sorted(headers))
    canonical = "".join(f"{key}:{headers[key]}\n" for key in sorted(headers))
    request = f"{method}\n{target.path}\n{target.query}\n{canonical}\n{names}\n{digest}"
    to_sign = f"AWS4-HMAC-SHA256\n{now}\n{scope}\n{hashlib.sha256(request.encode()).hexdigest()}"
    key = ("AWS4" + cfg["secretAccessKey"]).encode()
    for part in (day, region, "s3", "aws4_request"):
        key = hmac.digest(key, part.encode(), "sha256")
    signature = hmac.digest(key, to_sign.encode(), "sha256").hex()
    headers["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={cfg['accessKeyId']}/{scope}, SignedHeaders={names}, Signature={signature}"
    )
    return headers


def _s3(cfg, path, body, limit):
    region = cfg["region"]
    if cfg["provider"] == "b2":
        base = f"https://s3.{region}.backblazeb2.com"
    else:
        base = cfg.get("endpoint", f"https://s3.{region}.amazonaws.com")
    url = f"{base}/{cfg['bucket']}" + ("/" + path if path else "")
    method = "HEAD" if not path else "GET" if body is None else "PUT"
    now = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    # Backblaze does not support conditional PUT consistently. Check the
    # fresh, random object name first, with no overwrite fallback on error.
    if cfg["provider"] == "b2" and method == "PUT":
        _http("HEAD", url, _sign(cfg, "HEAD", url, None, now), accepted=(404,))
    return _http(method, url, _sign(cfg, method, url, body, now), body, limit=limit)


def _webdav(cfg, path, body, limit):
    headers = {"Authorization": _auth(cfg["username"], cfg["password"])}
    url = cfg["endpoint"]
    if not path:
        return _http("PROPFIND", url + "/", {**headers, "Depth": "0"}, accepted=(207,))
    if body is None:
        return _http("GET", f"{url}/{path}", headers, limit=limit)
    for folder in path.split("/")[:-1]:
        url += "/" + folder
        # A collection already present is reported as 405 by WebDAV.
        _http("MKCOL", url + "/", headers, accepted=(201, 405))
    headers["If-None-Match"] = "*"
    return _http("PUT", f"{cfg['endpoint']}/{path}", headers, body, accepted=(201,))


def _dropbox_auth(cfg):
    token = cfg.get("accessToken")
    if not token:
        response = _http(
            "POST",
            "https://api.dropboxapi.com/oauth2/token",
            {
                "Content-Type": "application/x-www-form-urlencoded",
                "Authorization": _auth(cfg["appKey"], cfg["appSecret"]),
            },
            urlencode({"grant_type": "refresh_token", "refresh_token": cfg["refreshToken"]}).encode(),
        )
        token = json.loads(response)["access_token"]
        if not isinstance(token, str) or not re.fullmatch("[!-~]{1,4096}", token):
            fail(502, "storage.auth")
    return {"Authorization": "Bearer " + token}


def _dropbox(cfg, path, body, limit):
    headers = _dropbox_auth(cfg)
    if not path:
        return _http("POST", "https://api.dropboxapi.com/2/users/get_current_account", headers)
    args = {"path": "/" + path}
    if body is not None:
        headers["Content-Type"] = "application/octet-stream"
        args.update(mode="add", autorename=False, strict_conflict=True)
    headers["Dropbox-API-Arg"] = json.dumps(args)
    route = "download" if body is None else "upload"
    return _http("POST", f"https://content.dropboxapi.com/2/files/{route}", headers, body, limit=limit)


def _sftp_folder(client, cfg, folder, *, create=False):
    """Walk the existing base and each application folder without accepting symlinks."""
    base = cfg.get("directory")
    directory = "/" if base else "."
    if not stat.S_ISDIR(client.stat(directory).st_mode):
        fail(502, "storage.unavailable")
    parents = base.strip("/").split("/") if base and base != "/" else []
    for index, component in enumerate(parents + (folder.split("/") if folder else [])):
        directory = posixpath.join(directory, component)
        try:
            attributes = client.lstat(directory)
        except FileNotFoundError:
            if not create or index < len(parents):
                raise
            try:
                client.mkdir(directory, mode=0o700)
            except OSError:
                # Another upload may have created the directory. Recheck its type below.
                pass
            attributes = client.lstat(directory)
        if not stat.S_ISDIR(attributes.st_mode):
            fail(502, "storage.unavailable")
    return directory


@contextmanager
def _sftp_client(cfg, *, timeout=30):
    import paramiko

    ip = _resolve(cfg["host"], cfg["port"])
    # Use a raw transport to avoid local agent identities, SSH configuration and key files.
    try:
        with socket.socket(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(12)
            sock.connect((ip, cfg["port"]))
            with paramiko.Transport(sock) as connection:
                connection.set_log_channel("usage.storage.ssh")
                connection.banner_timeout = connection.auth_timeout = connection.channel_timeout = 12
                deadline = threading.Timer(timeout, connection.close)
                deadline.daemon = True
                deadline.start()
                try:
                    connection.start_client(timeout=12)
                    fingerprint = connection.get_remote_server_key().fingerprint
                    if not hmac.compare_digest(cfg["hostKey"], fingerprint):
                        fail(502, "storage.auth")
                    connection.auth_password(cfg["username"], cfg["password"], fallback=False)
                    if not connection.is_authenticated():
                        fail(502, "storage.auth")
                    with connection.open_sftp_client() as client:
                        client.get_channel().settimeout(12)
                        yield client
                finally:
                    deadline.cancel()
    except paramiko.AuthenticationException:
        fail(502, "storage.auth")
    except paramiko.SSHException, paramiko.SFTPError, EOFError:
        fail(502, "storage.unavailable")


def _sftp(cfg, path, body, limit):
    with _sftp_client(cfg) as client:
        folder, name = posixpath.split(path or "")
        directory = _sftp_folder(client, cfg, folder, create=body is not None)
        if not path:
            return
        target = posixpath.join(directory, name)
        if body is None:
            if not stat.S_ISREG(client.lstat(target).st_mode):
                fail(502, "storage.unavailable")
            with client.open(target, "rb") as stream:
                return stream.read(limit + 1)
        # x+ requests exclusive creation and write access without truncation.
        with client.open(target, "x+b") as stream:
            stream.write(body)


def _transfer(config, key=None, data=None, limit=_META_LIMIT):
    cfg = validate_config(config)
    provider = cfg["provider"]
    if key is not None:
        _require(isinstance(key, str) and _KEY.fullmatch(key))
    path = cfg["prefix"] + "/" + key if key else None
    try:
        if provider == "sftp":
            return _sftp(cfg, path, data, limit)
        handler = {"s3": _s3, "b2": _s3, "webdav": _webdav, "dropbox": _dropbox}[provider]
        return handler(cfg, path, data, limit)
    except OSError, http.client.HTTPException, ValueError, TypeError, KeyError, RecursionError:
        fail(502, "storage.unavailable")


def test_storage(config):
    """Check access without uploading or removing a probe object."""
    _transfer(config)


def get(config, key, max_bytes):
    _require(type(max_bytes) is int and max_bytes > 0 and key is not None)
    value = _transfer(config, key, limit=max_bytes)
    if not value or len(value) > max_bytes:
        fail(502, "storage.integrity")
    return value


def put(config, key, data):
    """Accept only internally generated keys. Verify the persisted ciphertext before returning."""
    _require(isinstance(data, bytes) and data and key is not None)
    _transfer(config, key, data=data)
    if not hmac.compare_digest(get(config, key, len(data)), data):
        fail(502, "storage.integrity")
