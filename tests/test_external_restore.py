"""Offline restore checks with synthetic archives only."""

import hashlib
import io
import json
import stat
import tarfile

import pytest

from scripts import external_restore as restore

TARGET = "a" * 32
DOCUMENT = f"documents/{TARGET}/{'b' * 32}/{'c' * 32}.bin"
CIPHER = b"synthetic encrypted document" * 2
JOB = "job-" + "0" * 64
VALUE = b"synthetic pack" * 80000
DIGEST = hashlib.sha256(VALUE).hexdigest()
CONFIG = ("repository/config", b"config")
KEY = ("repository/keys/" + DIGEST, VALUE)
PACK = (f"repository/data/{DIGEST[:2]}/{DIGEST}", VALUE)


def member(archive, name, body, *, mode=0o600, kind=tarfile.REGTYPE):
    header = tarfile.TarInfo(name)
    header.size = len(body)
    header.mode = mode
    header.type = kind
    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
        header.linkname = "../outside"
    archive.addfile(header, io.BytesIO(body))


def bundle(
    tmp_path,
    items,
    *,
    layout="documents",
    source="docs-" + TARGET,
    form=tarfile.USTAR_FORMAT,
    change=None,
    extra=None,
    **kwargs,
):
    path = tmp_path / "synthetic.tar"
    with tarfile.open(path, "x", format=form) as archive:
        files = {}
        for name, body in items:
            member(archive, name, body, **kwargs)
            files[name] = hashlib.sha256(body).hexdigest()
        manifest = {"version": 1, "source": source, "layout": layout, "files": files}
        raw = json.dumps(manifest).encode()
        member(archive, "manifest.json", change(raw) if change else raw)
        if extra:
            member(archive, *extra)
    return path


def reject(path, tmp_path):
    destination = tmp_path / "new"
    with pytest.raises(restore.RECOVERY_ERRORS):
        restore.unpack(path, destination)
    assert not (destination / "manifest.json").exists()


@pytest.mark.parametrize("layout", ["native", "flat"])
def test_repository_layout_and_mode(tmp_path, layout):
    items = [CONFIG, KEY, PACK, ("repository/index/" + DIGEST, VALUE), ("repository/snapshots/" + DIGEST, VALUE)]
    path = bundle(tmp_path, items, source=JOB, layout=layout)
    destination = tmp_path / "private"
    restore.unpack(path, destination)
    assert stat.S_IMODE(destination.stat().st_mode) == 0o700
    for target in destination.rglob("*"):
        assert not target.is_symlink()
        assert stat.S_IMODE(target.stat().st_mode) == (0o700 if target.is_dir() else 0o600)
    assert json.loads((destination / "manifest.json").read_bytes())["layout"] == layout
    for name, data in items:
        assert (destination / name).read_bytes() == data


@pytest.mark.parametrize("form", [tarfile.USTAR_FORMAT, tarfile.PAX_FORMAT])
def test_document_and_existing_directory(tmp_path, form):
    path = bundle(tmp_path, [(DOCUMENT, CIPHER)], form=form)
    destination = tmp_path / "private"
    assert restore.main([path, destination]) == 0
    assert restore.main([path, destination]) == 1
    assert (destination / DOCUMENT).read_bytes() == CIPHER
    assert json.loads((destination / "manifest.json").read_bytes())["source"] == "docs-" + TARGET


@pytest.mark.parametrize(
    "items",
    [
        [KEY],
        [CONFIG],
        [CONFIG, KEY, KEY],
        [CONFIG, KEY, ("repository/data/ff/" + DIGEST, VALUE)],
        [CONFIG, KEY, ("repository/data/" + DIGEST, VALUE)],
        [CONFIG, KEY, ("repository/index/" + DIGEST, b"wrong bytes")],
        [CONFIG, KEY, ("repository/locks/" + DIGEST, VALUE)],
        [CONFIG, KEY, (DOCUMENT, CIPHER)],
    ],
)
def test_incomplete_or_inconsistent_repository(tmp_path, items):
    reject(bundle(tmp_path, items, source=JOB, layout="flat"), tmp_path)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"mode": 0o644},
        {"kind": tarfile.SYMTYPE},
        {"kind": tarfile.LNKTYPE},
        {"kind": tarfile.DIRTYPE},
        {"kind": tarfile.FIFOTYPE},
        {"kind": tarfile.GNUTYPE_SPARSE},
        {"source": "docs-" + "d" * 32},
        {"source": "docs-" + TARGET.upper()},
        {"layout": "flat"},
        {"layout": "unknown"},
        {"change": lambda raw: b"{}"},
        {"change": lambda raw: raw.replace(b'"version": 1', b'"version": true')},
        {"change": lambda raw: b'{"version":1,' + raw[1:]},
        {"change": lambda raw: b'{"extra":1,' + raw[1:]},
        {"change": lambda raw: raw.replace(hashlib.sha256(CIPHER).hexdigest().encode(), b"0" * 64)},
        {"change": lambda raw: raw.replace(b".bin", b".tmp")},
        {"extra": (DOCUMENT, CIPHER)},
        {"extra": ("manifest.json", b"{}")},
    ],
)
def test_invalid_document_and_manifest(tmp_path, kwargs):
    reject(bundle(tmp_path, [(DOCUMENT, CIPHER)], **kwargs), tmp_path)


@pytest.mark.parametrize("name", ["../outside", "/absolute", "documents/../outside", DOCUMENT + "/../escape"])
def test_no_arbitrary_paths_or_cli_disclosure(tmp_path, name, capsys):
    path = bundle(tmp_path, [(name, CIPHER)])
    assert restore.main([path, tmp_path / "new"]) == 1
    output = capsys.readouterr()
    assert name not in output.err and str(path) not in output.err and not output.out
    assert not (tmp_path / "outside").exists()


def test_refuse_symlink_source_and_destination(tmp_path):
    path = bundle(tmp_path, [(DOCUMENT, CIPHER)])
    link = tmp_path / "link"
    link.symlink_to(path)
    reject(link, tmp_path)
    parent = tmp_path / "parent"
    parent.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(OSError):
        restore.unpack(path, parent / "new")
    assert not (tmp_path / "new").exists()


@pytest.mark.parametrize("bound", ["MAX_BLOB", "MAX_MANIFEST"])
def test_size_limit(tmp_path, monkeypatch, bound):
    path = bundle(tmp_path, [(DOCUMENT, CIPHER)])
    monkeypatch.setattr(restore, bound, 16)
    reject(path, tmp_path)


@pytest.mark.parametrize("corrupt", [lambda raw: raw[:513], lambda raw: raw[:2048], lambda raw: raw + raw])
def test_incomplete_or_appended_tar(tmp_path, corrupt):
    path = bundle(tmp_path, [(DOCUMENT, CIPHER)])
    damaged = tmp_path / "damaged.tar"
    damaged.write_bytes(corrupt(path.read_bytes()))
    reject(damaged, tmp_path)
