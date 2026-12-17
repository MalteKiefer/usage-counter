"""Ephemeral loopback endpoint for the restic REST v2 repository protocol."""

import hashlib
import hmac
import json
import re
import secrets
import socket
import threading
from contextlib import contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_MAX_BLOB = 64 * 1024**2
_MAX_FILES = 100_000
_DIRECTORY = re.compile(r"(data|index|keys|locks|snapshots)/")
_DIGEST = re.compile(r"[a-f0-9]{64}")
_RANGE = re.compile(r"bytes=([0-9]{1,9})-([0-9]{0,9})")
_V2 = "application/vnd.x.restic.rest.v2"


def _listing(entries):
    seen = set()
    rows = []
    for item in entries:
        name, size = item["name"], item["size"]
        if not _DIGEST.fullmatch(name) or name in seen or len(seen) >= _MAX_FILES:
            raise ValueError
        if type(size) is not int or not 0 < size <= _MAX_BLOB:
            raise ValueError
        rows.append({"name": name, "size": size})
        seen.add(name)
    return json.dumps(rows, separators=(",", ":")).encode()


class _Request(BaseHTTPRequestHandler):
    # No keep-alive or access logs. The request URI contains an ephemeral capability.
    timeout = 10

    def log_message(self, *args):
        pass

    def send_error(self, code, *args):
        self._reply(code)

    def _reply(self, status, body=b"", *, length=None, content_type="application/octet-stream", interval=None):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Content-Length", str(len(body) if length is None else length))
        self.send_header("Content-Type", content_type)
        if interval:
            self.send_header("Content-Range", interval)
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def _handle(self):
        try:
            self._dispatch()
        except FileNotFoundError:
            self._reply(404)
        except FileExistsError:
            self._reply(409)
        except Exception:  # noqa: BLE001 - never forward provider diagnostics to restic or the log
            self._reply(502)

    do_GET = do_HEAD = do_POST = do_DELETE = _handle

    def _dispatch(self):
        root = self.server.root
        if (
            self.headers.get_all("Host") != [self.server.host]
            or not self.path.isascii()
            or self.requestline.split()[1] != self.path
            or not hmac.compare_digest(self.path[: len(root)], root)
        ):
            return self._reply(404)
        path = self.path[len(root) :]
        if any(len(self.headers.get_all(key, [])) > 1 for key in ("Content-Length", "Transfer-Encoding", "Range")):
            return self._reply(400)
        length = self.headers.get("Content-Length", "0")
        if not re.fullmatch(r"[0-9]{1,9}", length):
            return self._reply(400)
        size = int(length)
        if size > _MAX_BLOB:
            return self._reply(413)
        # Go sends a chunked, empty creation request. All file transfers require a known size.
        create = self.command == "POST" and path == "?create=true"
        if "Transfer-Encoding" in self.headers:
            if not create or self.headers["Transfer-Encoding"] != "chunked" or "Content-Length" in self.headers:
                return self._reply(400)
            if self.rfile.read(5) != b"0\r\n\r\n":
                return self._reply(400)
        if create:
            return self._reply(400 if size else 200)
        if size and self.command != "POST":
            return self._reply(400)
        if self.command == "GET" and (match := _DIRECTORY.fullmatch(path)):
            return self._reply(200, _listing(self.server.objects.list(match[1])), content_type=_V2)

        directory, _, digest = path.partition("/")
        if path != "config" and not (_DIRECTORY.fullmatch(directory + "/") and _DIGEST.fullmatch(digest)):
            return self._reply(404)
        objects = self.server.objects
        if self.command == "HEAD":
            size = objects.size(path)
            if type(size) is not int or not 0 < size <= _MAX_BLOB:
                return self._reply(502)
            return self._reply(200, length=size)
        if self.command == "DELETE":
            own_lock = directory == "locks" and path in self.server.locks
            pruning = self.server.allow_prune is True and directory in {"snapshots", "data", "index"}
            if not (own_lock or pruning):
                return self._reply(403)
            objects.delete(path)
            self.server.locks.discard(path)
            return self._reply(200)
        if self.command == "POST":
            if not size:
                return self._reply(400)
            body = self.rfile.read(size)
            if len(body) != size or digest and hashlib.sha256(body).hexdigest() != digest:
                return self._reply(400)
            objects.put(path, body)
            if directory == "locks":
                self.server.locks.add(path)
            return self._reply(200)
        self._read(path, digest)

    def _read(self, path, digest):
        requested = self.headers.get("Range")
        if requested is not None and not _RANGE.fullmatch(requested):
            return self._reply(416)
        body = self.server.objects.get(path)
        size = len(body)
        if not 0 < size <= _MAX_BLOB or digest and hashlib.sha256(body).hexdigest() != digest:
            return self._reply(502)
        if requested is None:
            return self._reply(200, body)
        first, last = requested[6:].split("-")
        start, end = int(first), min(size - 1, int(last)) if last else size - 1
        if start > end:
            return self._reply(416)
        return self._reply(206, memoryview(body)[start : end + 1], interval=f"bytes {start}-{end}/{size}")


class _Server(ThreadingHTTPServer):
    # Limit concurrent buffers and wait for accepted operations before releasing the backup lock.
    daemon_threads = False
    allow_reuse_address = False

    def __init__(self, objects, allow_prune):
        self.objects = objects
        self.allow_prune = allow_prune
        self.root = "/" + secrets.token_urlsafe(32) + "/"
        self.locks = set()
        self.pending = set()
        self.guard = threading.Lock()
        super().__init__(("127.0.0.1", 0), _Request)
        self.host = f"127.0.0.1:{self.server_port}"

    def process_request(self, request, client_address):
        with self.guard:
            if len(self.pending) >= 6:
                return self.shutdown_request(request)
            self.pending.add(request)
        try:
            super().process_request(request, client_address)
        except Exception:
            with self.guard:
                self.pending.remove(request)
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self.guard:
                self.pending.remove(request)

    def server_close(self):
        # Interrupt clients still sending headers before waiting on request threads.
        with self.guard:
            for connection in self.pending:
                with suppress(OSError):
                    connection.shutdown(socket.SHUT_RDWR)
        super().server_close()

    def handle_error(self, request, client_address):
        # A disconnected client must not expose the request or provider exception.
        pass


@contextmanager
def serve(objects, *, allow_prune=False):
    """Serve one already scoped repository for the duration of a restic operation."""
    with _Server(objects, allow_prune) as server:
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        try:
            yield f"rest:http://{server.host}{server.root}"
        finally:
            server.shutdown()
            worker.join()
