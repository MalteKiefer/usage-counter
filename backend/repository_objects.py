"""Restic REST objects in a dedicated backup folder, independent of the document store."""

import hmac
import http.client
import json
import posixpath
import re
import stat
from contextlib import contextmanager
from datetime import UTC, datetime
from functools import cached_property
from urllib.parse import quote, unquote, urlencode, urlsplit

from lxml import etree

from . import document_storage as transport
from .core import ApiError
from .storage_config import valid_prefix

MAX_BLOB = 64 * 1024**2
MAX_LIST = 8 * 1024**2
MAX_ENTRIES = 100_000
_FOLDERS = {"keys", "data", "index", "snapshots", "locks"}
_ID = re.compile(r"[0-9a-f]{64}")


def _require(ok):
    if not ok:
        raise OSError("storage.unavailable")


@contextmanager
def _errors():
    """Only absence, conflicts and a generic failure may cross the provider boundary."""
    try:
        yield
    except FileNotFoundError:
        raise FileNotFoundError from None
    except FileExistsError:
        raise FileExistsError from None
    except (
        ApiError,
        OSError,
        http.client.HTTPException,
        ValueError,
        TypeError,
        LookupError,
        AttributeError,
        RecursionError,
        etree.LxmlError,
    ):
        raise OSError("storage.unavailable") from None


def _length(size):
    if isinstance(size, str):
        _require(re.fullmatch(r"[0-9]{1,10}", size))
        size = int(size)
    _require(type(size) is int and 0 < size <= MAX_BLOB)
    return size


def _request(method, url, headers, body=None, *, accepted=(200,), limit=MAX_LIST):
    code, meta, raw = transport._response(method, url, headers, body, limit=limit)
    if code == 404:
        raise FileNotFoundError
    if code in {409, 412} and method == "PUT":
        raise FileExistsError
    _require(code in accepted)
    return meta, raw


def _xml(raw):
    parser = etree.XMLParser(
        encoding="UTF-8", resolve_entities=False, no_network=True, load_dtd=False, recover=False, huge_tree=False
    )
    root = etree.fromstring(raw, parser)
    _require(not parser.error_log and not root.getroottree().docinfo.doctype)
    return root


class _S3:
    def __init__(self, cfg):
        self.cfg = cfg
        base = cfg.get("endpoint", f"https://s3.{cfg['region']}.amazonaws.com")
        self.base = f"{base}/{cfg['bucket']}"

    def request(self, method, path="", body=None, **options):
        url = self.base + path
        now = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        signed = transport._sign(self.cfg, method, url, body, now)
        return _request(method, url, signed, body, **options)

    def size(self, key):
        return self.request("HEAD", "/" + key)[0]["Content-Length"]

    def get(self, key):
        return self.request("GET", "/" + key, limit=MAX_BLOB)[1]

    def put(self, key, data):
        self.request("PUT", "/" + key, data)

    def delete(self, key):
        self.request("DELETE", "/" + key, accepted=(204,))

    def entries(self, folder):
        params = {"list-type": "2", "prefix": folder + "/", "delimiter": "/"}
        for _ in range(1000):
            query = urlencode(sorted(params.items()), quote_via=quote)
            try:
                _, raw = self.request("GET", "?" + query)
            except FileNotFoundError:
                # S3 returns an empty page for a missing prefix. A 404 signals a missing bucket.
                raise OSError("storage.unavailable") from None
            root = _xml(raw)
            ns = "{http://s3.amazonaws.com/doc/2006-03-01/}" if root.tag.startswith("{") else ""
            _require(root.tag == ns + "ListBucketResult" and root.find(ns + "CommonPrefixes") is None)
            for item in root.findall(ns + "Contents"):
                key = item.findtext(ns + "Key")
                _require(key.startswith(params["prefix"]))
                if key != params["prefix"]:
                    yield key[len(params["prefix"]) :], item.findtext(ns + "Size")
            truncated = root.findtext(ns + "IsTruncated")
            if truncated == "false":
                return
            token = root.findtext(ns + "NextContinuationToken")
            _require(
                truncated == "true" and token and len(token) <= 8192 and token != params.get("continuation-token")
            )
            params["continuation-token"] = token
        raise OSError


class _WebDAV:
    def __init__(self, cfg):
        self.base = cfg["endpoint"]
        self.headers = {"Authorization": transport._auth(cfg["username"], cfg["password"])}

    def _properties(self, key, depth):
        url = self.base + "/" + key
        body = b'<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getetag/></prop></propfind>'
        _, raw = _request(
            "PROPFIND",
            url,
            {**self.headers, "Depth": str(depth), "Content-Type": "application/xml"},
            body,
            accepted=(207,),
        )
        root = _xml(raw)
        _require(root.tag == "{DAV:}multistatus")
        current = urlsplit(url)
        base = unquote(current.path)
        has_directory = False
        for item in root.findall("{DAV:}response"):
            href = urlsplit(item.findtext("{DAV:}href"))
            _require(
                (
                    not href.netloc
                    and not href.scheme
                    or href.scheme == current.scheme
                    and href.netloc.lower() == current.netloc.lower()
                )
                and not href.query
                and not href.fragment
            )
            path = unquote(href.path)
            props = {}
            for part in item.findall("{DAV:}propstat"):
                if re.fullmatch(r"HTTP/[\d.]+ 200(?: .*)?", part.findtext("{DAV:}status")):
                    props.update({el.tag: el for el in part.find("{DAV:}prop")})
            if depth and path.rstrip("/") == base.rstrip("/"):
                _require(not has_directory and props["{DAV:}resourcetype"].find("{DAV:}collection") is not None)
                has_directory = True
                continue
            _require(path.startswith(base) if depth else path == base)
            _require(len(props["{DAV:}resourcetype"]) == 0)
            etag = props.get("{DAV:}getetag")
            yield (
                path[len(base) :],
                _length(props["{DAV:}getcontentlength"].text),
                etag.text if etag is not None else None,
            )
        _require(not depth or has_directory)

    def entries(self, folder):
        for name, size, _ in self._properties(folder + "/", 1):
            yield name, size

    def size(self, key):
        return _request("HEAD", self.base + "/" + key, self.headers)[0]["Content-Length"]

    def get(self, key):
        return _request("GET", self.base + "/" + key, self.headers, limit=MAX_BLOB)[1]

    def put(self, key, data):
        url = self.base
        for part in key.split("/")[:-1]:
            url += "/" + part
            _request("MKCOL", url + "/", self.headers, accepted=(201, 405))
        _request("PUT", self.base + "/" + key, {**self.headers, "If-None-Match": "*"}, data, accepted=(201,))

    def delete(self, key):
        # WebDAV DELETE can remove entire collections. Only permit a checked file.
        ((_, _, etag),) = self._properties(key, 0)
        condition = {"If-Match": etag} if etag and re.fullmatch(r'"[!-~]{1,256}"', etag) else {}
        _request("DELETE", self.base + "/" + key, {**self.headers, **condition}, accepted=(200, 204))


class _Dropbox:
    def __init__(self, cfg):
        self.cfg = cfg

    @cached_property
    def headers(self):
        return transport._dropbox_auth(self.cfg)

    def _call(self, route, params, body=None):
        headers = self.headers.copy()
        content = route in {"upload", "download"}
        if content:
            headers["Dropbox-API-Arg"] = json.dumps(params)
            if body is not None:
                headers["Content-Type"] = "application/octet-stream"
        else:
            body = json.dumps(params).encode()
            headers["Content-Type"] = "application/json"
        hostname = "content.dropboxapi.com" if content else "api.dropboxapi.com"
        code, _, raw = transport._response(
            "POST",
            f"https://{hostname}/2/files/{route}",
            headers,
            body,
            limit=MAX_BLOB if route == "download" else MAX_LIST,
        )
        if code == 409:
            reason = json.loads(raw)["error_summary"]
            if reason.startswith(("path/not_found/", "path_lookup/not_found/")):
                raise FileNotFoundError
            if reason.startswith("path/conflict/"):
                if route == "create_folder_v2" and reason.startswith("path/conflict/folder/"):
                    return None
                raise FileExistsError
        _require(code == 200)
        return raw if route == "download" else json.loads(raw)

    def entries(self, folder):
        page = self._call("list_folder", {"path": "/" + folder, "limit": 1000})
        for _ in range(1000):
            for entry in page["entries"]:
                _require(entry[".tag"] == "file" and "symlink_info" not in entry)
                yield entry["name"], entry["size"]
            if page["has_more"] is False:
                return
            cursor = page["cursor"]
            _require(page["has_more"] is True and isinstance(cursor, str) and 0 < len(cursor) <= 16384)
            page = self._call("list_folder/continue", {"cursor": cursor})
        raise OSError

    def _file(self, key):
        meta = self._call("get_metadata", {"path": "/" + key})
        _require(meta[".tag"] == "file" and "symlink_info" not in meta)
        return meta

    def size(self, key):
        return self._file(key)["size"]

    def get(self, key):
        return self._call("download", {"path": "/" + key})

    def put(self, key, data):
        folder = ""
        for part in key.split("/")[:-1]:
            folder += "/" + part
            self._call("create_folder_v2", {"path": folder, "autorename": False})
        self._call(
            "upload", {"path": "/" + key, "mode": "add", "autorename": False, "strict_conflict": True}, data
        )

    def delete(self, key):
        revision = self._file(key)["rev"]
        _require(revision and isinstance(revision, str))
        self._call("delete_v2", {"path": "/" + key, "parent_rev": revision})


class _SFTP:
    def __init__(self, cfg):
        self.cfg = cfg

    @contextmanager
    def _file(self, key, *, create=False):
        # Sequential reads of a pack file may need hundreds of SSH round trips.
        with transport._sftp_client(self.cfg, timeout=180) as client:
            folder, name = posixpath.split(key)
            parent = transport._sftp_folder(client, self.cfg, folder, create=create)
            path = posixpath.join(parent, name)
            if create:
                try:
                    client.lstat(path)
                except FileNotFoundError:
                    yield client, path, None
                    return
                raise FileExistsError
            attrs = client.lstat(path)
            _require(stat.S_ISREG(attrs.st_mode))
            yield client, path, _length(attrs.st_size)

    def size(self, key):
        with self._file(key) as (_, _, size):
            return size

    def get(self, key):
        with self._file(key) as (client, path, size), client.open(path, "rb") as stream:
            data = stream.read(size + 1)
            _require(len(data) == size)
            return data

    def put(self, key, data):
        with self._file(key, create=True) as (client, path, _), client.open(path, "x+b") as stream:
            stream.set_pipelined(True)
            stream.write(data)

    def entries(self, folder):
        with transport._sftp_client(self.cfg) as client:
            path = transport._sftp_folder(client, self.cfg, folder)
            for item in client.listdir_iter(path, read_aheads=1):
                _require(stat.S_ISREG(item.st_mode))
                yield item.filename, item.st_size

    def delete(self, key):
        with self._file(key) as (client, path, _):
            client.remove(path)


class Objects:
    """Expose one dedicated flat REST namespace. Never accept caller supplied paths outside it."""

    def __init__(self, config, prefix):
        cfg = transport.validate_config(config)
        _require(isinstance(prefix, str) and len(prefix) <= 256 and valid_prefix(prefix))
        documents = cfg["prefix"].lower() + "/"
        folder = prefix.lower() + "/"
        _require(not (folder.startswith(documents) or documents.startswith(folder)))
        self.prefix = prefix + "/"
        self.backend = {"s3": _S3, "dropbox": _Dropbox, "webdav": _WebDAV, "sftp": _SFTP}[cfg["provider"]](cfg)

    def _key(self, path):
        _require(isinstance(path, str))
        if path != "config":
            folder, _, name = path.partition("/")
            _require(folder in _FOLDERS and _ID.fullmatch(name))
        return self.prefix + path

    def size(self, path):
        with _errors():
            return _length(self.backend.size(self._key(path)))

    def get(self, path):
        with _errors():
            data = self.backend.get(self._key(path))
            _length(len(data))
            return data

    def put(self, path, data):
        with _errors():
            _require(isinstance(data, bytes))
            _length(len(data))
            self.backend.put(self._key(path), data)
            _require(hmac.compare_digest(self.get(path), data))

    def list(self, directory):
        _require(isinstance(directory, str) and directory in _FOLDERS)
        entries = {}
        with _errors():
            try:
                for name, size in self.backend.entries(self.prefix + directory):
                    _require(_ID.fullmatch(name) and name not in entries and len(entries) < MAX_ENTRIES)
                    entries[name] = _length(size)
            except FileNotFoundError:
                _require(not entries)
        return [{"name": name, "size": size} for name, size in entries.items()]

    def delete(self, path):
        with _errors():
            key = self._key(path)
            _require(path != "config" and not path.startswith("keys/"))
            self.backend.delete(key)
