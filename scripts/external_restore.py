"""Verify an offline external storage archive into a new private directory.

A failed attempt may leave private partial files. Only a verified archive gets
a manifest. Retain the original archive and use a fresh path for each attempt.
"""

import hashlib
import json
import os
import re
import stat
import sys
import tarfile
from contextlib import contextmanager, suppress
from pathlib import Path

MAX_BLOB = 64 * 1024**2
MAX_MANIFEST = 128 * 1024**2
BLOCK = tarfile.BLOCKSIZE
RECOVERY_ERRORS = (OSError, ValueError, tarfile.TarError, RecursionError, MemoryError)
REPOSITORY = re.compile(r"repository/(keys|index|snapshots|data/[a-f0-9]{2})/([a-f0-9]{64})")
DOCUMENT = re.compile(r"documents/([a-f0-9]{32})/[a-f0-9]{32}/[a-f0-9]{32}\.bin")


def _require(condition):
    if not condition:
        raise ValueError("Invalid external archive")


@contextmanager
def _directory(path, *, create=False, parent=None):
    """Walk directories by descriptor without traversing symbolic links."""
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open(path.anchor or ".", flags, dir_fd=parent)
    try:
        parts = path.parts[1:] if path.anchor else path.parts
        for part in parts:
            if create:
                with suppress(FileExistsError):
                    os.mkdir(part, 0o700, dir_fd=fd)
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _output(root, name):
    path = Path(name)
    with _directory(path.parent, create=True, parent=root) as folder:
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
        return os.fdopen(os.open(path.name, flags, 0o600, dir_fd=folder), "wb")


def _header(stream):
    # Parse one physical header at a time. General TAR readers can process
    # unchecked sparse maps and unbounded extended attributes before yielding.
    entry = tarfile.TarInfo.frombuf(stream.read(BLOCK), "ascii", "strict")
    if entry.type == tarfile.XHDTYPE:
        # Python's PAX writer extends document paths beyond 100 bytes.
        _require(0 < entry.size <= BLOCK)
        block = stream.read(BLOCK)
        record = block[: entry.size]
        _require(len(block) == BLOCK and not any(block[entry.size :]))
        prefix = f"{entry.size} path=".encode()
        _require(record.startswith(prefix) and record.endswith(b"\n"))
        path = record[len(prefix) : -1].decode("ascii")
        entry = tarfile.TarInfo.frombuf(stream.read(BLOCK), "ascii", "strict")
        _require(entry.name == path[:100])
        entry.name = path
    _require(entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not entry.linkname and entry.mode == 0o600)
    return entry


def _padding(stream, size):
    length = -size % BLOCK
    _require(stream.read(length) == bytes(length))


def _unique(items):
    values = dict(items)
    _require(len(values) == len(items))
    return values


def _verify(raw, files):
    manifest = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    _require(isinstance(manifest, dict) and manifest.keys() == {"version", "source", "layout", "files"})
    _require(type(manifest["version"]) is int and manifest["version"] == 1 and manifest["files"] == files)
    source = manifest["source"]
    _require(isinstance(source, str))
    if manifest["layout"] == "documents":
        _require(files and re.fullmatch(r"docs-[a-f0-9]{32}", source))
        _require(all(name.startswith(f"documents/{source[5:]}/") for name in files))
    else:
        _require(manifest["layout"] in ("flat", "native") and re.fullmatch(r"job-[a-f0-9]{64}", source))
        _require("repository/config" in files and any(name.startswith("repository/keys/") for name in files))
        _require(all(name.startswith("repository/") for name in files))


def _extract(stream, root):
    files = {}
    minimum = 0
    while True:
        entry = _header(stream)
        name = entry.name
        if name == "manifest.json":
            break
        _require(name not in files and 0 < entry.size <= MAX_BLOB)
        repository = REPOSITORY.fullmatch(name)
        _require(name == "repository/config" or repository or DOCUMENT.fullmatch(name))
        if repository and repository[1].startswith("data/"):
            _require(repository[1][-2:] == repository[2][:2])
        minimum += len(name) + 69  # JSON path, separator, 64 digit hash and quotes.
        _require(minimum <= MAX_MANIFEST)
        digest = hashlib.sha256()
        remaining = entry.size
        with _output(root, name) as out:
            while remaining:
                chunk = stream.read(min(remaining, 1024**2))
                _require(chunk)
                digest.update(chunk)
                out.write(chunk)
                remaining -= len(chunk)
        _padding(stream, entry.size)
        files[name] = digest.hexdigest()
        if repository:
            _require(files[name] == repository[2])

    _require(minimum <= entry.size <= MAX_MANIFEST)
    raw = stream.read(entry.size)
    _require(len(raw) == entry.size)
    _padding(stream, entry.size)
    _require(stream.read(BLOCK * 2) == bytes(BLOCK * 2))
    while padding := stream.read(1024**2):
        _require(len(padding) % BLOCK == 0 and not any(padding))
    _verify(raw, files)
    with _output(root, "manifest.json") as out:
        out.write(raw)


def unpack(source: Path, destination: Path):
    """Accept an uncompressed export with a final integrity manifest."""
    with _directory(source.parent) as parent:
        fd = os.open(source.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream, _directory(destination.parent) as parent:
        info = os.fstat(stream.fileno())
        _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        os.mkdir(destination.name, 0o700, dir_fd=parent)
        with _directory(Path(destination.name), parent=parent) as root:
            _extract(stream, root)


def main(args):
    if len(args) != 2:
        print("Usage: python3 scripts/external_restore.py ARCHIVE.tar NEW_DIRECTORY", file=sys.stderr)
        return 2
    try:
        unpack(Path(args[0]), Path(args[1]))
    except RECOVERY_ERRORS:
        print("Recovery failed. Keep the original archive and retry in a new directory.", file=sys.stderr)
        return 1
    print("Archive structure and checksums verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
