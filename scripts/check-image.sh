#!/usr/bin/env bash
set -euo pipefail

export USAGE_COUNTER_IMAGE="${1:?Pass the local image tag or pulled registry digest}"

# Test a custom port independently of the Compose deployment.
(
  container="$(docker run --detach --pull=never --env PORT=8081 --health-interval=1s \
    --health-start-period=0s "$USAGE_COUNTER_IMAGE")"
  trap 'docker rm --force --volumes "$container" >/dev/null' EXIT
  for _ in {1..30}; do
    if [ "$(docker inspect --format '{{.State.Health.Status}}' "$container")" = healthy ]; then
      docker exec "$container" node --input-type=module -e '
        import assert from "node:assert/strict";
        const base = "http://127.0.0.1:" + process.env.PORT;
        for (const route of ["/", "/settings"]) {
          const response = await fetch(base + route);
          assert.equal(response.status, 200);
          assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
          assert.ok(response.headers.has("ratelimit"));
          await response.text();
        }
      '
      exit 0
    fi
    sleep 1
  done
  docker logs "$container"
  exit 1
)

# Exercise the shipped restic binary without a network or cloud credentials.
docker run --rm --pull=never --network none --interactive --workdir /app/scripts \
  "$USAGE_COUNTER_IMAGE" node --input-type=module < scripts/check-restic.js

# Use disposable volumes and the same image for the app and the isolated worker.
export COMPOSE_FILE=docker-compose.yml:docker-compose.ocr.yml:docker-compose.ci.yml
export COMPOSE_PROJECT_NAME="usage-counter-ocr-ci-$$"
export COMPOSE_DISABLE_ENV_FILE=1
trap 'docker compose down --volumes' EXIT
docker compose config --quiet
docker compose up --detach --no-build --pull never
address="$(docker compose port app 3001)"
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
OCR_TEST_ORIGIN="http://$address" node scripts/check-contract-ocr.js --check-worker-restart
