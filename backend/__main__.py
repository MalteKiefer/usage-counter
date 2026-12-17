import logging
import os

import uvicorn

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    # Keep HTTP request URLs and OIDC discovery details out of operational logs.
    logging.getLogger("httpx2").setLevel(logging.WARNING)
    uvicorn.run(
        "backend.main:create_app",
        factory=True,
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "3001")),
        proxy_headers=False,
        access_log=False,
        limit_concurrency=128,
        timeout_keep_alive=10,
    )
