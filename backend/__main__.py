import logging
import os

import uvicorn


def create_web():
    from .main import create_app

    app = create_app()
    if port := os.getenv("METRICS_PORT"):
        from .metrics import instrument

        return instrument(app, int(port))
    return app


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    # Keep HTTP request URLs and OIDC discovery details out of operational logs.
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    uvicorn.run(
        create_web,
        factory=True,
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "3001")),
        proxy_headers=False,
        access_log=False,
        limit_concurrency=128,
        timeout_keep_alive=10,
    )
