"""Exercise the local restic capability with an isolated, memory-only repository."""

import hashlib
import http.client
import json
import os
import shutil
import socket
import threading
from urllib.parse import urlsplit

import pytest

from backend.restic import Restic
from backend.restic_bridge import serve
from backend.storage_config import StorageError

DATA = b"synthetic ciphertext"
NAME = hashlib.sha256(DATA).hexdigest()
PATH = "data/" + NAME


class Memory:
    def __init__(self):
        self.items = {}
        self.lock = threading.Lock()

    def size(self, path):
        return len(self.get(path))

    def get(self, path):
        with self.lock:
            if path not in self.items:
                raise FileNotFoundError
            return self.items[path]

    def put(self, path, body):
        with self.lock:
            if path in self.items:
                raise FileExistsError
            self.items[path] = body

    def delete(self, path):
        with self.lock:
            del self.items[path]

    def list(self, directory):
        with self.lock:
            return [
                {"name": file.partition("/")[2], "size": len(value)}
                for file, value in self.items.items()
                if file.startswith(directory + "/")
            ]


def request(endpoint, method, path, body=None, headers=None, *, capability=True):
    url = urlsplit(endpoint.removeprefix("rest:"))
    assert url.hostname == "127.0.0.1"
    connection = http.client.HTTPConnection(url.hostname, url.port, timeout=4)
    try:
        connection.request(method, (url.path if capability else "/wrong/") + path, body, headers or {})
        response = connection.getresponse()
        return response.status, response.read(), dict(response.headers)
    finally:
        connection.close()


def test_capability_is_scoped_short_lived_and_not_logged(capsys, caplog):
    objects = Memory()
    with serve(objects) as endpoint:
        assert request(endpoint, "POST", PATH, DATA, capability=False)[0] == 404
        assert request(endpoint, "POST", PATH, DATA, headers={"Host": "example.org"})[0] == 404
        assert request(endpoint, "GET", "keys/../" + PATH)[0] == 404
        assert request(endpoint, "POST", "data/%2e%2e/config", DATA)[0] == 404
        assert request(endpoint, "DELETE", "")[0] == 404
        assert request(endpoint, "PUT", PATH, DATA)[0] == 501
        assert request(endpoint, "POST", PATH + "ff", DATA)[0] == 404
        assert request(endpoint, "POST", PATH, b"different")[0] == 400
        assert request(endpoint, "POST", PATH, headers={"Content-Length": str(64 * 1024**2 + 1)})[0] == 413
        assert request(endpoint, "GET", PATH)[0] == 404
        assert not objects.items
        assert request(endpoint, "POST", PATH, DATA)[0] == 200
        assert request(endpoint, "POST", PATH, DATA)[0] == 409
        assert request(endpoint, "DELETE", PATH)[0] == 403
        assert request(endpoint, "POST", "config", b"old config")[0] == 200
        assert request(endpoint, "POST", "config", b"new config")[0] == 409
        assert objects.items["config"] == b"old config"
        assert request(endpoint, "DELETE", "config")[0] == 403
        assert request(endpoint, "DELETE", "locks/" + "b" * 64)[0] == 403
        assert request(endpoint, "POST", "locks/" + NAME, DATA)[0] == 200
        assert request(endpoint, "DELETE", "locks/" + NAME)[0] == 200
    with pytest.raises(OSError):
        request(endpoint, "GET", PATH)
    with serve(objects, allow_prune=True) as second:
        assert urlsplit(second[5:]).path != urlsplit(endpoint[5:]).path
        assert request(second, "DELETE", "config")[0] == 403
        assert request(second, "DELETE", "keys/" + NAME)[0] == 403
        assert request(second, "DELETE", PATH)[0] == 200
    assert objects.items == {"config": b"old config"}
    output = capsys.readouterr()
    assert not output.err and not output.out
    assert urlsplit(endpoint[5:]).path not in caplog.text


def test_exit_interrupts_unfinished_posts():
    objects = Memory()
    with socket.socket() as sock:
        sock.settimeout(3)
        with serve(objects) as endpoint:
            url = urlsplit(endpoint.removeprefix("rest:"))
            sock.connect(("127.0.0.1", url.port))
            sock.sendall(
                f"POST {url.path}config HTTP/1.1\r\nHost: {url.netloc}\r\nContent-Length: 8\r\n\r\nx".encode()
            )
            assert request(endpoint, "GET", "keys/")[0] == 200
        assert not sock.recv(1)
    assert not objects.items


def test_restic_v2_listing_and_ranges():
    objects = Memory()
    objects.put(PATH, DATA)
    with serve(objects) as endpoint:
        status, body, headers = request(endpoint, "GET", "data/")
        assert status == 200 and headers["Content-Type"] == "application/vnd.x.restic.rest.v2"
        assert json.loads(body) == [{"name": NAME, "size": len(DATA)}]
        status, body, headers = request(endpoint, "HEAD", PATH)
        assert status == 200 and not body and headers["Content-Length"] == str(len(DATA))
        status, body, headers = request(endpoint, "GET", PATH, headers={"Range": "bytes=2-8"})
        assert status == 206 and body == DATA[2:9] and headers["Content-Range"] == f"bytes 2-8/{len(DATA)}"
        assert request(endpoint, "GET", PATH, headers={"Range": "bytes=1-"})[1] == DATA[1:]
        for value in ("bytes=4-1", "bytes=100-", "bytes=1-3,5-9", "bad"):
            assert request(endpoint, "GET", PATH, headers={"Range": value})[0] == 416
        objects.items[PATH] = b"tamper"
        assert request(endpoint, "GET", PATH)[0] == 502
        objects.items["data/../secret"] = DATA
        assert request(endpoint, "GET", "data/")[0] == 502


def test_provider_errors_are_private(capsys, caplog):
    class Broken(Memory):
        def get(self, path):
            raise RuntimeError("synthetic private diagnostics")

    with serve(Broken()) as endpoint:
        status, body, _ = request(endpoint, "GET", PATH)
        assert status == 502 and not body
    output = capsys.readouterr()
    assert "synthetic private diagnostics" not in output.out + output.err + caplog.text


@pytest.mark.skipif(not shutil.which("restic"), reason="requires native restic")
def test_restic_init_check_restore_and_explicit_retention(tmp_path):
    objects = Memory()
    job = {
        "id": "offline",
        "region": "us-west-004",
        "bucket": "offline-check",
        "prefix": "sample",
        "keepLast": 1,
        "keepDaily": 0,
        "keepWeekly": 0,
        "keepMonthly": 0,
    }

    def client(endpoint):
        repo = Restic(job, "fixture", "fixture", "synthetic-test-password")
        repo.env = {
            "RESTIC_PASSWORD": repo.env["RESTIC_PASSWORD"],
            "RESTIC_REPOSITORY": endpoint,
            "PATH": os.environ["PATH"],
        }
        return repo

    def upload(repo, name):
        directory = tmp_path / name
        directory.mkdir(mode=0o700)
        source = directory / "usage.db"
        source.touch(mode=0o600)
        source.write_bytes(b"synthetic ledger " + name.encode())
        return repo.backup(directory)

    with serve(objects) as endpoint:
        repo = client(endpoint)
        repo.init()
        assert repo.list() == []
        first = upload(repo, "first")
        second = upload(repo, "second")
        assert repo.prune() == [first]
        with pytest.raises(StorageError, match="storage.previewChanged"):
            repo.prune([second])
        assert all(b"synthetic ledger" not in blob for blob in objects.items.values())

    with serve(objects, allow_prune=True) as endpoint:
        repo = client(endpoint)
        repo.check(full=True)
        assert [row["id"] for row in repo.list()] == [second, first]
        restored = tmp_path / "recovered"
        restored.mkdir(mode=0o700)
        repo.restore(second, restored)
        assert (restored / "usage.db").read_bytes() == b"synthetic ledger second"
        assert repo.prune([first]) == [first]
        assert [row["id"] for row in repo.list()] == [second]
        repo.check(full=True)
    assert not objects.list("locks")
