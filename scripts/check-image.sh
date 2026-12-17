#!/usr/bin/env bash
set -euo pipefail

export USAGE_COUNTER_IMAGE="${1:?Pass the local image tag or pulled registry digest}"
# Exercise the exact image's restic binary without a network or cloud credentials.
docker run --rm --pull=never --network none --interactive "$USAGE_COUNTER_IMAGE" \
  python - < tests/test_b2_restic.py

# Use unique disposable volumes, a synthetic password and a random loopback port.
unset PGDATA_VOLUME COMPOSE_ENV_FILES
export COMPOSE_FILE=docker-compose.yml:docker-compose.ocr.yml:docker-compose.ci.yml
export COMPOSE_DISABLE_ENV_FILE=1
COMPOSE_PROJECT_NAME="usage-counter-ocr-ci-$(openssl rand -hex 8)"
export COMPOSE_PROJECT_NAME
if docker compose version >/dev/null 2>&1; then
  compose=(docker compose)
  export OCR_STANDALONE_COMPOSE=0
else
  compose=(docker-compose)
  export OCR_STANDALONE_COMPOSE=1
fi

scratch="$(mktemp -d "$HOME/.usage-ci.XXXXXXXX")"
export POSTGRES_PASSWORD_FILE="$scratch/password"
cleanup() {
  "${compose[@]}" down --volumes --rmi local || true
  rm -f "$scratch/password"
  rmdir "$scratch"
}
trap cleanup EXIT
openssl rand -hex 32 > "$scratch/password"
# Only our user can traverse the private directory. Both container UIDs can read the bind mount.
chmod 0444 "$scratch/password"

"${compose[@]}" config --quiet
database_image="$("${compose[@]}" config --images db)"
"${compose[@]}" build db

# Test the image's upgrade guard without mounting any host or project data.
docker run --rm --pull=never --network none --tmpfs /var/lib/postgresql:mode=1777 "$database_image" sh -ec '
  test "$(id -u)" != 0
  test ! -e /usr/local/bin/gosu
  mkdir -p /var/lib/postgresql/18/docker
  echo 18 > /var/lib/postgresql/18/docker/PG_VERSION
  if POSTGRES_PASSWORD=local-ci-only timeout 15 docker-entrypoint.sh postgres > /tmp/startup.log 2>&1; then
    exit 1
  fi
  grep -Fq /var/lib/postgresql/18/docker /tmp/startup.log
  test ! -e "$PGDATA/PG_VERSION"
'

if ! "${compose[@]}" up --detach --wait --wait-timeout 90 --no-build --pull never; then
  "${compose[@]}" logs --tail=40
  exit 1
fi
address="$("${compose[@]}" port app 8081)"
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]

"${compose[@]}" exec -T app python - <<'PY'
import json
import os
import urllib.request

from backend.db import connect, database_url

assert os.geteuid() == 1000
assert os.environ["PORT"] == "8081"
with connect(database_url(os.environ)) as db:
    row = db.execute("SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname=current_user").fetchone()
    assert tuple(row) == ("usage", False, False, False, False)

for route in ["/", "/settings", "/docs", "/docs/swagger-ui.css", "/docs/swagger-ui-bundle.js", "/openapi.json"]:
    with urllib.request.urlopen("http://127.0.0.1:8081" + route, timeout=5) as response:
        assert response.status == 200 and response.headers["RateLimit"]
        content = response.read()
        if route == "/openapi.json":
            assert "/api/admin/b2" in json.loads(content)["paths"]
        elif route in {"/", "/settings", "/docs"}:
            assert response.headers.get_content_type() == "text/html"
        else:
            assert len(content) > 1024
print("Verified PostgreSQL role, nondefault port, frontend routes and offline Swagger assets.")
PY
OCR_TEST_ORIGIN="http://$address" node scripts/check-contract-ocr.js --check-worker-restart
