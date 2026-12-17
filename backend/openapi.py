"""Write the API contract to stdout without opening a database or loading secrets."""

import json
from tempfile import TemporaryDirectory

from .main import _application, settings


def export():
    with TemporaryDirectory() as work:
        config = settings({"DATABASE_URL": "unused", "DATA_DIR": work})
        return _application(config).openapi()


if __name__ == "__main__":
    print(json.dumps(export(), ensure_ascii=False, indent=2, allow_nan=False))
