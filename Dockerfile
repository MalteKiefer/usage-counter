# syntax=docker/dockerfile:1
# Multi-platform image indexes. Keep Dependabot's seven day cooldown.
ARG PYTHON_IMAGE=python:3.13-alpine3.25@sha256:87f4d9a392eadb3a39dc97fbed5a9cc78656c84b3d9b90661ec819ac16aa44c5

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS web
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
RUN apk add --no-cache restic tzdata font-liberation poppler-utils tesseract-ocr tesseract-ocr-data-deu tesseract-ocr-data-eng \
 && rm -rf /usr/local/lib/python3.13/site-packages/pip* /usr/local/lib/python3.13/ensurepip /usr/local/bin/pip* \
 && mkdir -p /data /ocr-spool \
 && chown 1000:1000 /data /ocr-spool \
 && chmod 0700 /data /ocr-spool
COPY --from=packages /app/.venv ./.venv
COPY --from=web /app/dist ./dist
COPY --from=web /app/swagger ./swagger
COPY backend ./backend
RUN chmod -R a+rX /app/backend /app/dist /app/swagger
USER 1000:1000
VOLUME ["/data"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['PORT'] + '/api/session', timeout=3).close()"]
CMD ["python", "-m", "backend"]
