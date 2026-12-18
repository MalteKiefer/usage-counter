# This image never starts as root, so no privilege switching helper is needed.
FROM postgres:19-alpine@sha256:ccbaa9d38cdd48ded82d58c008539b7548dc854a5691aa1807f07f64d4104f54
RUN apk add --no-cache 'krb5-libs>=1.22.4-r0' \
 && rm /usr/local/bin/gosu
USER postgres
COPY --chown=postgres:postgres init.sql /docker-entrypoint-initdb.d/10-usage.sql
