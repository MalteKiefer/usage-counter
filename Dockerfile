# syntax=docker/dockerfile:1

# Multi-arch index digest of node:24-alpine, resolved from Docker Hub on 2026-12-11.
# Update deliberately: Dependabot proposes new digests for the docker ecosystem.
ARG NODE_IMAGE=node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY index.html vite.config.js ./
COPY src ./src
COPY public ./public
COPY server ./server
RUN npm run build && npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    DB_PATH=/data/usage.db
WORKDIR /app
# Keep restic and OCR packages on the pinned Alpine release branch and pick up its security fixes.
# hadolint ignore=DL3018
RUN apk add --no-cache restic font-liberation poppler-utils tesseract-ocr tesseract-ocr-data-deu tesseract-ocr-data-eng
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server ./server
COPY --from=build /app/src/lib ./src/lib
COPY --from=build /app/dist ./dist
# The application and isolated OCR worker need Node at runtime. Remove package managers.
# Source checkouts can use a restrictive umask. Keep runtime files root owned and readable.
RUN chmod -R a+rX /app/package.json /app/server /app/src /app/dist \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
 && mkdir -p /data /ocr-spool && chown 1000:1000 /data /ocr-spool \
 && chmod 0700 /ocr-spool
USER 1000:1000
VOLUME ["/data"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + Number(process.env.PORT || 3001) + '/api/session').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server/index.js"]
