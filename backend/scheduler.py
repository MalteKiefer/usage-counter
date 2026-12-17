"""One PostgreSQL elected scheduler per installation, independent of the web workers."""

import argparse
import logging
import signal
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event

HEARTBEAT = Path("/tmp/usage-scheduler")
POLL = 5
logger = logging.getLogger(__name__)


def healthy():
    try:
        return 0 <= time.time() - HEARTBEAT.stat().st_mtime < 45
    except OSError:
        return False


def _tick(run, app):
    try:
        run(app)
    except Exception as exc:  # noqa: BLE001 - supervise jobs without exposing provider diagnostics
        logger.error("scheduled_operation_failed %s %s", run.__module__, type(exc).__name__)


def serve(app, stop):
    import psycopg

    from . import auth, storage_admin
    from .db import SCHEDULER_LOCK, acquire, connect

    # A slow repository operation must not stall leader checks, auth maintenance or readiness.
    with ThreadPoolExecutor(max_workers=2) as pool:
        running = {}
        while not stop.is_set():
            try:
                with connect(app.state.config.database_url) as db:
                    # Release leadership even when a lost node cannot close its TCP connection.
                    db.execute("SET idle_session_timeout='45s'")
                    leader = False
                    due = {}
                    while not stop.is_set():
                        if not db.execute("SELECT NOT pg_is_in_recovery()").fetchone()[0]:
                            break
                        if not leader and acquire(db, SCHEDULER_LOCK):
                            leader = True
                            db.execute("SET application_name='usage-counter-scheduler'")
                            logger.info("scheduler.leader")
                        HEARTBEAT.touch(mode=0o600)
                        if leader:
                            now = time.monotonic()
                            for run, interval in ((auth.tick, 3600), (storage_admin.tick, 60)):
                                if now >= due.get(run, 0) and (run not in running or running[run].done()):
                                    running[run] = pool.submit(_tick, run, app)
                                    due[run] = now + interval
                        stop.wait(POLL)
            except psycopg.Error:
                logger.warning("scheduler.database_unavailable")
            stop.wait(POLL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--healthcheck", action="store_true")
    if parser.parse_args().healthcheck:
        return 0 if healthy() else 1

    from .main import create_app

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    stop = Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    serve(create_app(), stop)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
