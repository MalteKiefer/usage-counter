# syntax=docker/dockerfile:1
# Multi-platform image indexes. Keep Dependabot's seven day cooldown.
ARG PYTHON_IMAGE=python:3.15-alpine3.25@sha256:48c53a5a356e3f955049f568808a1497e3d2fed2db1f792b6525218e3bf7d8c7

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY index.html vite.config.js ./
COPY src ./src
COPY public ./public
RUN npm run build && mkdir swagger
WORKDIR /app/node_modules/swagger-ui-dist
RUN cp swagger-ui-bundle.js swagger-ui.css swagger-ui-bundle.js.LICENSE.txt LICENSE NOTICE /app/swagger/

FROM ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af AS uv
FROM ${PYTHON_IMAGE} AS packages
WORKDIR /app
COPY --from=uv /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-build --no-cache

FROM ${PYTHON_IMAGE} AS runtime
ENV PATH="/app/.venv/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=3001 \
    HOST=0.0.0.0 \
    DATA_DIR=/data
WORKDIR /app
# Run only distribution packages from the pinned Alpine release branch.
# hadolint ignore=DL3018
RUN apk add --no-cache 'busybox>=1.38.0-r13' 'busybox-binsh>=1.38.0-r13' 'ssl_client>=1.38.0-r13' \
    'sqlite-libs>=3.54.1-r1' postgresql19-client restic tzdata font-liberation poppler-utils tesseract-ocr tesseract-ocr-data-deu tesseract-ocr-data-eng \
 && rm -rf /usr/local/lib/python3.15/site-packages/pip* /usr/local/lib/python3.15/ensurepip /usr/local/bin/pip* \
 && mkdir -p /data /ocr-spool \
 && chown 1000:1000 /data /ocr-spool \
 && chmod 0700 /data /ocr-spool
COPY --from=packages /app/.venv ./.venv
COPY --from=web /app/dist ./dist
COPY --from=web /app/swagger ./swagger
COPY backend ./backend
COPY scripts/external_backup.py ./scripts/
RUN chmod -R a+rX /app/backend /app/dist /app/swagger /app/scripts
USER 1000:1000
VOLUME ["/data"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['PORT'] + '/api/session', timeout=3).close()"]
CMD ["python", "-m", "backend"]
