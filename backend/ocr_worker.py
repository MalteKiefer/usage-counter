"""Run as a separate user container with the private queue and no network or database access."""

import json
import logging
import os
import re
import resource
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from threading import Event

from . import document_ocr
from . import ocr_queue as queue
from .tariff import suggestions

MAX_TEXT = 64 * 1024


def command(end, program, *args):
    remaining = end - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    with tempfile.TemporaryFile() as output:
        subprocess.run(
            [program, *args],
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.DEVNULL,
            env={"PATH": os.environ["PATH"], "LC_ALL": "C", "OMP_THREAD_LIMIT": "1", "HOME": "/tmp"},
            timeout=min(remaining, 10),
            check=True,
        )
        if output.tell() > MAX_TEXT:
            raise ValueError("Helper output exceeds limit")
        output.seek(0)
        return output.read(MAX_TEXT).decode("utf8", errors="replace")


def extract(pdf, scratch):
    end = time.monotonic() + 90
    info = command(end, "pdfinfo", pdf)
    match = re.search(r"^Pages:\s+(\d+)\s*$", info, re.MULTILINE)
    if not match or (pages := int(match[1])) < 1:
        raise ValueError("Invalid page count")
    content = []
    total = 0
    prefix = scratch / "page"
    for page in range(1, min(pages, 8) + 1):
        window = ("-f", str(page), "-l", str(page))
        text = command(end, "pdftotext", "-layout", "-enc", "UTF-8", *window, pdf, "-")
        if sum(ch.isalnum() for ch in text) < 24:
            command(end, "pdftoppm", *window, "-singlefile", "-scale-to", "2400", "-gray", "-png", pdf, prefix)
            image = prefix.with_suffix(".png")
            text = command(end, "tesseract", image, "stdout", "-l", "deu+eng", "--dpi", "240")
            image.unlink()
        total += len(text.encode())
        if total > MAX_TEXT:
            raise ValueError("Text exceeds limit")
        content.append(text)
    return "\n\n".join(content), pages > 8


def work(root):
    for _, job, done in sorted(queue.jobs(root)):
        working = job / "work.pdf"
        if done:
            working.unlink(missing_ok=True)
            continue
        try:
            (job / "input.pdf").replace(working)
        except FileNotFoundError:
            if not working.exists():
                continue
        payload = b'{"state":"failed"}'
        try:
            with tempfile.TemporaryDirectory() as directory:
                scratch = Path(directory)
                pdf = scratch / "input.pdf"
                pdf.write_bytes(queue.read(working, 2 * 1024**2))
                text, truncated = extract(pdf, scratch)
                document = queue.NAME.fullmatch(job.name)["document"]
                fields = document_ocr.suggestions(text, document) if document else suggestions(text, job.name[65:])
                body = json.dumps(
                    {"state": "ready", "suggestions": fields, "truncated": truncated}, ensure_ascii=False
                ).encode()
                if len(body) <= queue.RESULT_LIMIT:
                    payload = body
        except OSError, ValueError, subprocess.SubprocessError:
            logging.getLogger(__name__).warning("ocr.extraction_failed")
        try:
            queue.write(job / "result.json", payload)
            working.unlink(missing_ok=True)
        except FileNotFoundError:
            pass  # Document was deleted or replaced.
        return


def health(root):
    now = time.time()
    age = now - (root / queue.HEARTBEAT).lstat().st_mtime
    pending = []
    failed = 0
    for born, job, done in queue.jobs(root, prune=False):
        if not done:
            pending.append(now - born)
        elif queue.status(job)["state"] == "failed":
            failed += 1
    oldest = max(pending, default=0)
    return {
        "ready": 0 <= age <= 120 and oldest <= queue.PENDING,
        "queueDepth": len(pending),
        "failedJobs": failed,
        "oldestPendingMs": int(oldest * 1000),
        "heartbeatAgeMs": int(age * 1000),
    }


def main():
    root = queue.prepare(os.environ["OCR_SPOOL_DIR"])
    if not root:
        raise ValueError("Missing OCR_SPOOL_DIR")
    if "--healthcheck" in sys.argv:
        try:
            result = health(root)
        except OSError, ValueError:
            result = {"ready": False, "error": "queue_unavailable"}
        print(json.dumps(result))
        return 0 if result["ready"] else 1
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024**2, 16 * 1024**2))
    for helper in ("pdfinfo", "pdftotext", "pdftoppm"):
        command(time.monotonic() + 10, helper, "-v")
    if not {"deu", "eng"} <= set(command(time.monotonic() + 10, "tesseract", "--list-langs").split()):
        raise RuntimeError("German and English language data required")
    # Kubernetes runs this worker as PID 1. Drain the current PDF before leaving the spool.
    stop = Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    while not stop.is_set():
        try:
            queue.write(root / queue.HEARTBEAT, b"")
            work(root)
        except OSError, ValueError:
            logging.getLogger(__name__).warning("ocr.queue_unavailable")
        stop.wait(1)


if __name__ == "__main__":
    sys.exit(main())
