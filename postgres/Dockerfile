# This image never starts as root, so no privilege switching helper is needed.
FROM postgres:19-alpine@sha256:6b82e2d3451fb17269ec8993e3aaad8e02f8d729c8c207a0a3cb83a3e938b6b8
RUN apk add --no-cache 'busybox>=1.38.0-r13' 'busybox-binsh>=1.38.0-r13' 'ssl_client>=1.38.0-r13' \
    'krb5-libs>=1.22.4-r0' \
 && rm /usr/local/bin/gosu
USER postgres
COPY --chown=postgres:postgres init.sql /docker-entrypoint-initdb.d/10-usage.sql
