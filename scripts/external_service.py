#!/usr/bin/python3
"""Back up independent Usage Counter sources via a dedicated systemd service and server restic credentials."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = "usage5"
SOURCE = re.compile(r"(?:job-[0-9a-f]{64}|docs-[0-9a-f]{32})")
ID = re.compile("[0-9a-f]{64}")
PATH = "/usr/bin:/bin"
ERRORS = (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError)


def require(ok):
    if not ok:
        raise ValueError("Invalid source or missing snapshot")


def web():
    data = subprocess.check_output(
        [
            "/usr/bin/docker",
            "ps",
            "--filter",
            "label=com.docker.compose.project=" + PROJECT,
            "--filter",
            "health=healthy",
            "--format",
            '{{.ID}} {{.Label "com.docker.compose.service"}}',
        ],
        env={"PATH": PATH},
        stderr=subprocess.DEVNULL,
        text=True,
    )
    (container,) = re.findall(r"^([a-f0-9]{12}) web[0-9]*$", data, re.MULTILINE)
    return container


def stream(container, source):
    require(re.fullmatch("[a-f0-9]{12}", container) and (source == "inventory" or SOURCE.fullmatch(source)))
    return ["/usr/bin/docker", "exec", "-i", "--user", "1000:1000", container, "python", "-B", "-", source]


def inventory(container):
    with (HERE / "external_backup.py").open("rb") as program:
        result = json.loads(
            subprocess.check_output(
                stream(container, "inventory"),
                stdin=program,
                stderr=subprocess.DEVNULL,
                env={"PATH": PATH},
            )
        )
    require(result["version"] == 1 and isinstance(result["sources"], dict))
    for name, item in result["sources"].items():
        require(SOURCE.fullmatch(name) and set(item) == {"provider", "enabled"})
        require(item["provider"] in ("s3", "sftp", "b2", "webdav", "dropbox") and type(item["enabled"]) is bool)
    return result["sources"]


def backup(tag, filename, command=(), payload=None):
    # Only the outer restic service loads the server's B2 credentials. Start the
    # source reader with an empty environment and never give it any server paths.
    args = [
        "/usr/bin/systemd-run",
        "--quiet",
        "--pipe",
        "--wait",
        "-p",
        "EnvironmentFile=/etc/restic/b2.env",
        "-p",
        "NoNewPrivileges=yes",
        "-p",
        "ProtectHome=yes",
        "-p",
        "ProtectSystem=strict",
        "-p",
        "PrivateTmp=yes",
        "-p",
        "MemoryMax=640M",
        "-p",
        "Environment=GOMAXPROCS=2",
        "-p",
        "RuntimeMaxSec=40min",
        "/usr/bin/restic",
        "--no-cache",
        "--password-file",
        "/etc/restic/password",
        "--retry-lock",
        "90s",
        "backup",
        "--json",
        "--tag",
        tag,
        "--stdin-filename",
        filename,
    ]
    if command:
        args.extend(["--stdin-from-command", "--", "/usr/bin/env", "-i", "PATH=" + PATH, *command])
    else:
        require(payload)
        args.append("--stdin")
    result = subprocess.run(args, input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
    records = [json.loads(line) for line in result.stdout.splitlines()]
    (summary,) = [r for r in records if r.get("message_type") == "summary"]
    require(
        ID.fullmatch(summary["snapshot_id"])
        and summary["total_files_processed"] == 1
        and summary["total_bytes_processed"] > 0
    )
    return summary["snapshot_id"]


def run():
    container = web()
    sources = inventory(container)
    saved = {}
    disabled = []
    failed = []
    for name, item in sources.items():
        if not item["enabled"]:
            disabled.append(name)
            continue
        try:
            saved[name] = backup(
                "usage-external",
                name + ".tar",
                ["/usr/bin/python3", "-I", str(HERE / "external_service.py"), "emit", container, name],
            )
        except ERRORS:
            failed.append(name)
            print("External source failed", name[:17], file=sys.stderr)
    stable = inventory(container) == sources
    status = {
        "version": 1,
        "sources": sources,
        "snapshots": saved,
        "disabled": disabled,
        "failed": failed,
        "stable": stable,
    }
    receipt = backup(
        "usage-external-index", "usage-external.json", payload=json.dumps(status, sort_keys=True).encode()
    )
    print(
        f"External backup index {receipt[:12]} saved={len(saved)} disabled={len(disabled)} failed={len(failed)} stable={stable}"
    )
    require(stable and not failed)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        if len(sys.argv) == 4 and sys.argv[1] == "emit":
            command = stream(*sys.argv[2:])
            with (HERE / "external_backup.py").open("rb") as program:
                os.dup2(program.fileno(), 0)
                os.execve(command[0], command, {"PATH": PATH})
        require(len(sys.argv) == 1)
        run()
    except ERRORS:
        sys.exit("External backup incomplete. Check server job status and storage availability.")
