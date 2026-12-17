# Backups and recovery

Ledger exports, application archives and PostgreSQL dumps cover **all properties**. A job name, account label, bucket prefix or preview filter cannot restrict them to a single property. The optional host service archives each external source separately.

| Method | Contents | Recovery target |
| --- | --- | --- |
| **Settings → Backups → Export a backup** | Properties, meters, observations, refills, gauges, tariffs, contract PDFs, document originals and reviews | Replace the ledger in the running app after reviewing the preview |
| **Backup jobs** or `python -m backend.archive --export PATH` | Ledger plus users, preferences, disabled accounts, grants, audit history, reading corrections, refill operations, settings, job status and the previous recovery ledger | Preview the ledger from a snapshot in Settings, or import the entire archive offline into an empty PostgreSQL installation |
| **[Kubernetes recovery](#kubernetes-recovery)** | Verified native PostgreSQL dump and a private configuration archive, optionally external copies and repository histories | A fresh database and a separate namespace |
| **Native PostgreSQL dump** | Database tables including shared storage targets, object links, job configuration, encrypted credentials, sessions and token records | Restore separately with PostgreSQL tools in an isolated environment |
| **[External storage recovery](#external-storage-recovery)** | One encrypted snapshot per linked document destination or job repository, plus a separate run index | Extract the selected source into a new private directory. Recover the matching database and vault key separately. |

Keep a separate, protected copy of the PostgreSQL password, SSO configuration, provider credentials, repository passwords, job IDs and locations, and the local storage vault key. **Application archives exclude sessions, pending logins, API tokens, storage account and job configuration, external document locations and credentials, encryption keys and deployment secrets.** Local archives and SQL dumps contain private data in readable form. Store them on encrypted storage with restricted access.

## Kubernetes recovery

The [Helm chart](charts/usage-counter/README.md) runs `python -m backend.kube_backup` in a CronJob without Docker access. This is a separate disaster recovery copy of the installation. Application jobs continue to support all configured storage providers.

1. Reserve a dedicated Backblaze B2 bucket or prefix outside application job repositories. Provision a bucket scoped key. Store the recovery credentials independently of the cluster and the storage vault.
2. In a protected administration environment, set `RESTIC_REPOSITORY` to `s3:https://s3.<region>.backblazeb2.com/<bucket>/<prefix>`. Supply `AWS_DEFAULT_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and a strong `RESTIC_PASSWORD` through the secret manager. Initialize only a confirmed new repository once using `restic --no-cache init`. For an existing repository, verify access with `restic --no-cache snapshots`. The CronJob never initializes or prunes the repository.
3. Create the Kubernetes Secret with the four keys listed in the chart guide. Set `backup.secretName` and `backup.enabled=true`. The CronJob derives the region from the destination. The default schedule runs hourly at minute 17 UTC. Set `backup.external=true` to include linked external documents and complete application job repositories. Verify source provider permissions and egress. Leave `backup.localClaim` empty in production.
4. Trigger a first run outside the hourly window. Inspect the Job result and the run identifier. CronJob concurrency protection applies to scheduled executions. Avoid starting overlapping manual Jobs.

```sh
job=usage-check-$(date -u +%Y%m%d%H%M%S)
kubectl -n usage-counter create job "$job" --from=cronjob/usage-counter-backup
kubectl -n usage-counter wait --for=condition=complete "job/$job" --timeout=50m
```

All snapshots from one run carry a `run-<uuid>` tag. The worker streams a PostgreSQL custom dump and reads it back through `pg_restore` without executing SQL. It compares the decrypted configuration archive with the original bytes. When external mirroring is requested, inspect the index for failures, disabled sources and stability. A failed transfer leaves the verified database and configuration snapshots available. A busy application repository defers external backup and fails the Job. Monitor failures and backup age.

| Tag | Contents |
| --- | --- |
| `usage-postgresql` | `/usage-postgresql.dump`, including documents, identities, audit records, storage accounts, targets, encrypted credentials and job configuration. Temporary request counters and prune confirmations have empty tables after restore |
| `usage-config` | `/usage-config.tar`, containing `vault-key`, `config/runtime.json`, the application database password and the configured SSO and CA files |
| `usage-external-index`, `usage-external` | Optional [external recovery data](#external-storage-recovery) including a per run inventory and separate source archives |

Keep the chart, release values, repository credentials, TLS issuer configuration and cluster infrastructure definitions independently. The CronJob does not archive Kubernetes resources, unrelated Secrets, temporary OCR queues or historical water correction files on the data volume. Snapshot that volume separately if these historical files are needed. Synchronous replication alone does not provide point in time recovery. Add operator managed WAL archiving if that is required.

### Rehearse a restore

Use a private encrypted filesystem, a new empty database, and an isolated namespace with no access to production providers. Keep all schedulers and CronJobs offline. Use the same verified run for both snapshots. The following commands assume the destination role, database and recovery credentials are already supplied by a protected environment.

```sh
set -eu
umask 077
work=$(mktemp -d)
restic --no-cache snapshots --tag "${RUN_TAG:?select one verified run}"
restic --no-cache dump "${DATABASE_SNAPSHOT:?select database}" /usage-postgresql.dump > "$work/usage.dump"
restic --no-cache dump "${CONFIG_SNAPSHOT:?select configuration}" /usage-config.tar > "$work/usage-config.tar"
pg_restore --exit-on-error --no-owner --no-acl --single-transaction --dbname="${NEW_DATABASE:?fresh isolated database}" "$work/usage.dump"
mkdir "$work/configuration"
tar -xf "$work/usage-config.tar" -C "$work/configuration"
```

Transfer the recovered vault key and identity files to the new secret manager without printing their contents. Configure the destination database credentials and host for the restored cluster. Do not copy the source connection details blindly. Verify counts, sequences, checksums, provider links and credentials before allowing egress. Run the chart against the isolated database with `scheduler.replicas=0`, `backup.enabled=false`, `auth.mode=disabled` and `gateway.enabled=false`. The chart disables the embedded scheduler. Test external recovery into separate directories. Do not point a rehearsal at production storage for writes. Enable scheduling only after the previous writer has been quiesced and the restored installation has been approved for cutover.

## Electricity and heat registers

On startup, the PostgreSQL migration extends the meter and tariff checks for [electricity and heat registers](README.md#electricity-and-heat-balances). Existing Power meters keep their kind, readings and units. Review their use as grid imports before interpreting a combined balance.

Ledger format 6 still applies. Restore backups containing the new kinds only with an application version that supports them. Keep a database snapshot from before the upgrade for rollback. In a separate restore, check matching observation times, tariffs and the resulting balances.

## Upgrade from SQLite 4.3

1. Stop the old application and preserve its entire data volume. Keep the original unchanged for rollback. Prepare a trusted, consistent, standalone SQLite snapshot. The importer also recognizes earlier multi property schemas without time zones, tariffs or contract documents. Use a proper SQLite backup if the old database still has a WAL. The importer refuses adjacent `-wal`, `-shm` or `-journal` files. Deleting those files can lose committed changes.
2. Follow the [Compose setup](README.md) to create the PostgreSQL password secret at `./secrets/postgres_password`. The host variable `POSTGRES_PASSWORD_FILE` can select another file. Compose mounts the secret as `/run/secrets/postgres_password`. PostgreSQL stores its data in the separate `pgdata` volume.
3. For automatic import, keep the old `data` volume attached to the same Compose project with the standalone file at `/data/usage.db`. Compose sets `LEGACY_SQLITE_PATH=/data/usage.db`. On startup the app checks the source, imports into an empty PostgreSQL database and records completion. Subsequent starts skip the completed import. A missing file allows a new installation to start empty. If you expect existing data, verify the mounted path and counts before accepting any writes.
4. For a manual review, start only PostgreSQL. Run the preview **before starting the new app**. The preview initializes the destination schema and rolls back the imported records.

```sh
docker compose up -d --wait db
docker compose run --rm --no-deps app python -m backend.archive /data/usage.db
```

Check the reported counts. To commit the reviewed import, run the following commands with the same source and destination.

```sh
docker compose run --rm --no-deps app python -m backend.archive /data/usage.db --apply
docker compose up -d
```

Check representative readings, tariffs, PDFs, grants and disabled accounts. Look for `installation.import_complete` in the logs after automatic import. Preserve the old snapshot separately so an empty replacement volume cannot accidentally reuse an outdated file. To roll back, stop the new app and use the preserved 4.3 installation. Reconcile any writes made after migration before switching back.

## Document storage and recovery

**Settings → Storage targets** is available to signed in administrators listed in `AUTH_ADMIN_EMAILS`. Add a destination, enter its connection details, save, then test access. Use separate restricted accounts for different purposes. A test checks metadata access without writing a probe. Each document transfer performs a separate write and readback check.

| Destination | Setup |
| --- | --- |
| Backblaze B2 | Connect an account here, then register an existing private bucket or explicitly create one. Choose **Manage accounts and buckets** inside the target editor. Select the bucket and save the target for both documents and backups. Grant bucket access and object read and write permissions. |
| Amazon S3 and compatible services | Supply an existing private bucket, its region, access key ID, secret and optional session token. Leave the endpoint blank for AWS. Compatible endpoints must accept HTTPS, path style requests, Signature V4 and conditional writes. For R2 use the account endpoint and region `auto`. |
| Dropbox | Use a refresh token with the app key and app secret, or supply an access token and replace it before expiry. Grant account information access for testing and content read and write access for transfers. |
| WebDAV and Nextcloud | Supply the existing HTTPS directory URL, username and application password. Use the actual WebDAV endpoint. The server must allow collection creation, conditional writes and reads. |
| SFTP over SSH | Supply the host, port, username, password and the server's SHA256 host key fingerprint obtained independently. Choose an existing absolute base directory or leave it blank for the login directory. |

Use a relative prefix of up to eight components containing letters, digits, underscores or hyphens. The default is `usage-documents`. Keep document and restic prefixes separate. The app checks for overlapping job and document paths on the same target. Use distinct paths across accounts, aliases and mounts as well. Dropbox paths are compared across all configured Dropbox accounts. Use the B2 connector for Backblaze. Document storage has no prune or delete operation. The backup scheduler and retention policies cover restic repositories only.

Storage locations must resolve to public addresses. The app does not follow redirects. An administrator may rename a linked destination, rotate credentials or disable it. Disabling it blocks external reads and uploads and pauses all linked jobs. An overdue job may run as soon as the target is enabled again. The local PDF stays available. To change the destination path for future documents, add a new destination. Keep the old account, object names and encryption key available.

Application backups include local originals and confirmed reviews. Restoring one recreates the library locally without replaying transactions, reconnecting destinations or changing provider files. A backup from before format 6 may replace a populated library with an empty one. Review the counts and keep an independent current export. After restoring, make new external copies if required. To preserve exact provider links and credentials, retain a native PostgreSQL dump and the matching storage vault key, protected separately. Existing remote copies alone cannot rebuild the ledger.

If a provider accepts bytes but verification or the final database transaction fails, the provider may retain an unlinked encrypted object. The application never deletes it. A failed transfer does not report a saved link. Keep the source PDF until the upload succeeds.

## Upgrading storage

Before upgrading, keep a PostgreSQL dump and a protected copy of the matching storage vault key. The web service links each old direct bucket job to a shared target during startup. A single enabled target with the same account and bucket registration is reused. Otherwise the migration creates a target with a neutral name such as `Storage 1` and a document folder outside all known repository paths. Previously disabled targets stay disabled. Review the new target names and permissions before uploading documents.

The migration preserves job IDs, schedules, retention, last success, repository credentials, paths and external source identifiers. It does not initialize repositories or move remote objects. If an unsafe overlap or vault error blocks conversion, the transaction rolls back. Check the original paths and key before retrying. Do not initialize a replacement repository.

After migration, version 5.4 cannot create a direct bucket job in the updated schema. It can also misinterpret scheduling history for converted jobs. If a rollback is necessary, keep scheduling offline and verify the matching database and vault in an isolated recovery environment before resuming jobs.

Use the [storage API](README.md#storage-api) for automation. A job always requires a storage target. Review delegated permissions and update clients that rely on the earlier routes or error codes. Generic repository errors use `repository.*` and storage errors use `storage.*`. Provider specific Backblaze errors still use `b2.*`.

## Set up encrypted backup jobs

Enable SSO and list the responsible administrators in `AUTH_ADMIN_EMAILS`. Allow those identities through your sign in policy. Use a secure browser session. Use one embedded scheduler per Compose database or the elected scheduler group in Kubernetes and reserve each repository for a single job. The published image includes restic.

1. In **Settings → Storage targets**, save and test a destination from the table above. Use restricted credentials and review any provider charges before provisioning a bucket. For Backblaze, see [application key capabilities](https://www.backblaze.com/docs/cloud-storage-application-key-capabilities).
2. Grant list, read, create and delete access within the dedicated repository folder. Restic creates temporary locks and must be able to release them even when cleanup is disabled. S3 requires bucket listing and object access. Dropbox requires `files.metadata.read`, `files.content.read` and `files.content.write`. For WebDAV allow `PROPFIND` at depths 0 and 1, `MKCOL`, `HEAD`, conditional `PUT`, `GET` and `DELETE`. SFTP needs permission to list and create directories and manage files in them.
3. In **Backup jobs → Jobs**, choose **Add job**. Select the storage target, a permanent job ID and a dedicated folder such as `usage-counter/daily`. This folder starts at the destination base, alongside the document folder. Never use document storage or another repository as its parent or child. Set a unique random repository password with at least 16 characters, including four distinct characters. Keep an independent password vault copy. Start with interval `0` and automatic cleanup disabled.
4. Under **Retention and maintenance**, initialize a new empty repository once. For an existing repository, retain its original ID, destination, prefix and password, then use **Test repository access**. Run **Back up now**, **Run full check**, **List snapshots** and **Preview restore**. Cancel the preview and rehearse offline recovery before enabling cleanup.

The app encrypts saved credentials and repository passwords with AES GCM using a separate 32 byte key. On first use it can create `/data/usage.b2.key` or the absolute path configured by `STORAGE_MASTER_KEY_FILE`. The original filename and the previous `B2_MASTER_KEY_FILE` variable remain supported. If both variables are set, they must reference the same path. Keep the original variable when using an older host reader with a custom key path. Keep this regular file owned by the service user, accessible only to that user, with no symbolic or hard links. A database dump containing storage settings needs its matching key. The local key and a restic repository password serve different purposes.

To rotate account credentials, supply both replacement values for the same account and test access to the linked buckets. Editing a repository password in Settings changes only the locally stored copy. **Remove locally** preserves remote buckets and snapshots. Only unused storage targets can be unregistered. A target with linked documents or jobs can be disabled. An account or bucket registration cannot be removed while it is referenced.

For a one time import of an existing 4.3 jobs file, keep its referenced secret files available and start with `docker compose -f docker-compose.yml -f docker-compose.b2.yml up -d`. The overlay mounts `./secrets/b2` read only and sets `B2_JOBS_FILE=/run/b2/jobs.json`. Include any other required overlays. Verify the imported jobs, save the local encryption key separately and remove the import overlay on subsequent deployments. Manage later changes in Settings.

### Schedule and retention

An interval of 1 to 8760 hours schedules automatic backups. Zero keeps a job manual. A job without a prior success is due immediately. The scheduler checks once per minute, runs jobs serially and waits at least an hour between automatic attempts. Review **Last successful backup** and **Next backup** for each destination.

The default policy keeps the latest 7 snapshots plus 7 daily, 4 weekly and 12 monthly snapshots. Restic retains the union of those sets using UTC. Keep at least one recent snapshot. Set an optional period to zero to disable it. Manual cleanup lists the snapshot IDs before deletion. Confirmation expires after 15 minutes and is bound to the job, administrator and reviewed plan. Automatic cleanup runs after upload, a repository check and verification that the new snapshot is listed. It refuses to delete that snapshot.

Review [restic's Backblaze guidance](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#backblaze-b2) when setting bucket lifecycle rules. Hidden versions can still occupy space after pruning. Keep an independent protected copy in case the application credentials are compromised.

## Restore a ledger in Settings

For a browser export, use **Encrypt and download** over HTTPS or localhost and save the password separately. The browser handles encryption and decryption locally. An unencrypted JSON download exposes all ledger data and PDFs to anyone with the file.

Use **Restore backup** to select a browser file. For a remote backup, select a job, choose **List snapshots**, check the date and ID, then choose **Preview restore**. The app verifies the downloaded archive in private staging and extracts its ledger. Review record counts, tariffs, contract documents and the number of grants that will be removed. Save a separate copy of the current ledger first.

Confirmation replaces the whole ledger, **clears property grants** and keeps existing users, sessions and preferences. Review the new properties and reassign grants afterwards. Both a confirmed replacement and an applied water migration revoke all property scoped API keys. Reissue those keys only after verifying access. Other clients must reload the data generation before writing. One previous ledger remains available for download until the next replacement. A changed file, changed records or grants, or a preview older than 15 minutes requires a new review. The default JSON limit is 25 MiB, configurable with `BACKUP_LIMIT_MB`. Use offline recovery for larger ledgers or to recover accounts and grants.

## Export and recover an application archive offline

Use the matching application version. Configure the database through `DATABASE_URL_FILE`, `DATABASE_URL` or the PostgreSQL environment and secret used by Compose. The following commands run inside an environment with the backend installed and access to the intended database.

### Create a local archive

```sh
set -eu
umask 077
private="$(mktemp -d)"
python -m backend.archive --export "$private/usage.ucarchive"
```

The parent directory must belong to the service user and exclude group and other access. The destination must be new. Copy the file to protected independent storage. Confirming a water correction plan in Settings also creates a local archive under `$DATA_DIR/water-migrations/` before changing readings.

### Extract one B2 snapshot

Use an isolated machine with restic. Set `B2_DIR` to a protected directory containing the selected job's independently saved credentials. Replace the example region, bucket, prefix and job ID with the actual values.

```sh
set -eu
umask 077
export AWS_DEFAULT_REGION=eu-central-003
export RESTIC_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/example-europe-backups/usage-counter/daily
export RESTIC_PASSWORD_FILE="$B2_DIR/repository-password"
AWS_ACCESS_KEY_ID="$(cat "$B2_DIR/key-id")"
AWS_SECRET_ACCESS_KEY="$(cat "$B2_DIR/application-key")"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
restic --no-cache check --read-data
restic --no-cache snapshots --host usage-counter-daily --tag usage-counter:daily --path /usage.db --json
```

Set `SNAPSHOT` to the full ID of the reviewed snapshot. The repository path remains `/usage.db` across versions. Current snapshots contain a portable application archive. Older 4.3 snapshots contain a SQLite file. The importer detects the format.

```sh
private="$(mktemp -d)"
restic --no-cache dump "$SNAPSHOT" /usage.db > "$private/usage.ucarchive"
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD_FILE RESTIC_REPOSITORY AWS_DEFAULT_REGION
```

### Extract a snapshot from S3, Dropbox, WebDAV or SFTP

The most direct recovery uses **Backup jobs** with the same destination, job ID, folder and repository password. Existing Backblaze repositories retain the native layout above.

For offline extraction from other targets, copy the complete dedicated repository folder into a fresh private directory on an isolated machine. Keep the provider copy unchanged. These connectors use the flat restic REST layout. In a separate local working copy, keep `config`, `index`, `keys`, `locks` and `snapshots` in place. Copy each pack from `data/<64 hex digits>` to `data/<first two digits>/<64 hex digits>`, starting with an empty local data directory. Reject symlinks, duplicate names and unexpected files. Set `RESTIC_REPOSITORY` to the working copy and `RESTIC_PASSWORD_FILE` to the independent password file. Run the full check, snapshot listing and dump commands above with your job ID. Stop if the integrity check fails.

### Import into an empty PostgreSQL target

Stop writers and point the recovery environment at a **fresh, isolated database**. Keep the original volume intact. Use only a trusted archive. A checksum detects corruption but cannot establish who supplied the file.

```sh
python -m backend.archive "$private/usage.ucarchive"
```

After reviewing the counts, commit the import with the same file.

```sh
python -m backend.archive "$private/usage.ucarchive" --apply
```

Sign in again and issue new API tokens where required. Verify readings, PDFs, correction history, disabled accounts and grants against the expected recovery point. Account changes made since the snapshot may need to be reapplied. Reconnect B2 accounts and jobs using the saved configuration and original repository passwords. Verify access before restoring schedules or reopening the service.

## Keep a separate PostgreSQL dump

Use the database container's [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) to capture the complete application database. Save to a new directory on a protected host volume.

```sh
set -eu
umask 077
out="$(mktemp -d)"
docker compose exec -T db pg_dump --username=usage --dbname=usage --format=custom > "$out/usage.dump"
docker compose exec -T db pg_restore --list < "$out/usage.dump"
```

Encrypt the dump before moving it off the host. Keep its matching storage vault key separately and preserve deployment configuration, database roles and secrets independently. Reviewing the archive list checks the catalog only. Rehearse a full [pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html) into a fresh isolated database with `--exit-on-error`. Keep the app stopped while reviewing restored sessions, API tokens, accounts, job schedules and authentication configuration. Invalidate outdated credentials and prevent rehearsal jobs from contacting production repositories.

## External storage recovery

The native PostgreSQL dump preserves originals, references and encrypted settings. A separate server service can copy the actual provider objects into the encrypted server restic repository on B2. It includes linked document ciphertext and all snapshots, keys, indexes, packs and repository configuration in each configured job folder. It works with B2, S3, Dropbox, WebDAV and SFTP. Provider version histories, unlinked uploads, arbitrary bucket contents and transient locks are outside this scope.

### Server installation

The [6.1.0 release](https://github.com/MalteKiefer/usage-counter/releases/tag/v6.1.0) includes a signed bundle of the five host files from `scripts/`. Verify the detached signature with the release signing key before installation. Updating the container image alone leaves host services unchanged. The 6.0 reader requires the 6.0 application modules. If a rollback to 5.4 is planned, retain the installed 5.4 reader and its original vault key path until the rollback window closes. The templates expect Docker Compose project `usage5` and one healthy service named `web` or `web` followed by digits. For the default Compose service `app`, adjust the project and service selector in `external_service.py` and the installation paths first. The host needs systemd, Python 3.13 or later, Docker and restic. The destination must be a dedicated, initialized server repository. Keep it separate from every application job. Configure the existing restic environment file `/etc/restic/b2.env` and password file `/etc/restic/password` through the server secret manager. Do not copy these files into the app.

1. Install `external_backup.py`, `external_service.py`, `external_restore.py` and `usage-external-backup.service` in the protected, root owned directory `/srv/usage-v5/backup-external/`. Keep its contents in the configuration backup.
2. Install the service unit in `/etc/systemd/system/` and `30-external.conf` in `/etc/systemd/system/usage-postgres-backup.service.d/`. Reload systemd, verify the dependency and start `usage-external-backup.service` once. The existing PostgreSQL and configuration service triggers a separate external run on success. A failure in a provider cannot invalidate the native dump. The external reader needs a healthy web service. After a maintenance window, verify a new run with the web service online.
3. Monitor both services and the encrypted run index. Check for overdue runs and paused sources. Verify that recovery of documents and provider access is possible with a corresponding database dump and vault key. Back up these files after key rotation.

Each enabled source is read again on every run. A job interval of zero stops automatic creation of new application snapshots. It still allows the host service to copy the existing repository. Disabling a storage target suspends its document and job transfers. Earlier versions allowed jobs linked directly to a B2 bucket. Version 6.0 migrates these jobs to shared targets on startup.

Allow for provider download charges and available bandwidth. Each restic task has 40 minutes within the overall 48 minute service deadline. The external reader limits each object to 64 MiB, including B2 objects. A B2 repository inventory can contain up to 100,000 objects excluding `config`. Restic deduplicates content at the destination.

Failed sources are reported independently. A missing repository, an active lock or an integrity failure can leave a source without a snapshot. A change to the overall source inventory can mark the run unstable even when it saved snapshots. Disabled sources are listed and skipped. No source cleanup is requested. The server repository's own retention policy still applies. These separate snapshots do not form an atomic transaction with the database or with each other.

### Rehearse a restore

Use a trusted server restic environment, private storage and a new directory. List snapshots with tag `usage-external-index`. Select the exact index by time. Restore `/usage-external.json` with `restic --no-lock restore "$INDEX" --target "$WORK/index" --verify --overwrite never`.

The index maps each saved source to an exact `usage-external` snapshot. An empty `sources` map means there were no linked document destinations or jobs. A missing index means coverage is unknown. A successful run requires `stable: true` and an empty `failed` list. Also check `disabled` and match every required source against `snapshots` before choosing a recovery point. For an older source, use the index from the corresponding time.

With `SOURCE` and `SNAPSHOT` from the chosen index, restore only into new directories.

```sh
umask 077
restic --no-lock restore "$SNAPSHOT" --target "$WORK/input" --verify --overwrite never
python3 scripts/external_restore.py "$WORK/input/$SOURCE.tar" "$WORK/verified"
```

A successful extraction writes `manifest.json` last. Disregard incomplete output. Use a fresh path for a retry. The restore tool never writes to cloud storage.

* The source `docs-<target ID>` contains `documents/<target ID>/<document ID>/<remote key>`. The remote key already includes the `.bin` extension. Match IDs and keys to the restored database. Verify authentication and the PDF digest with the application and its original key in isolation. Keep the original encrypted bytes when restoring to a new private destination.
* The `repository/` directory is ready for local restic access. Flat service paths are converted to native pack paths without rewriting objects. To rebuild a flat provider repository, map `data/ab/ab…` back to `data/ab…`. B2 already uses native paths. The source identifier is `job-` followed by the hash returned by `storage_config.target(job)`. Keep repository passwords separately. Using the recovered repository and its own password, run `restic --no-lock check --read-data`, compare the complete snapshot ID list, then extract `/usage.db` from the reviewed ID. Follow the [offline import procedure](#import-into-an-empty-postgresql-target).

## Upgrade PostgreSQL 18 to 19

This procedure applies to the dedicated Compose installation. Follow the [PostgreSQL major upgrade guidance](https://www.postgresql.org/docs/19/upgrading.html) for other installations. Keep the existing Compose project name, app data volume and secrets throughout. Stop all writers on the old version, including external clients. Stop the OCR service too if enabled.

```sh
docker compose stop app
```

Create and inspect a [private database dump](#keep-a-separate-postgresql-dump) while the old database is still running. Record the original volume name, table counts, latest observations and sequence values. Keep a copy of the previous release and configuration. Stop the old database. Switch to the new Compose files with their matching `postgres/` folder. Choose a **new, unused volume** and persist its name in `.env`, for example `PGDATA_VOLUME=usage-counter_pgdata19`. Never point a fresh installation at an existing unrelated volume. Compose intentionally refuses an incompatible old cluster.

Start only the new database and restore the trusted dump. Use `out` from the previous step. The new image initializes the restricted database role.

```sh
set -eu
docker compose build db
docker compose up -d --wait --no-deps db
docker compose exec -T db pg_restore --username=usage --dbname=usage \
  --no-owner --no-acl --exit-on-error --single-transaction < "$out/usage.dump"
docker compose exec -T db psql -U usage -d usage -c \
  'SELECT (SELECT count(*) FROM objects), (SELECT count(*) FROM meters), (SELECT count(*) FROM readings)'
```

Verify the full contents, including contracts, account access, settings, sequence values and scheduled jobs. On failure, leave writers stopped. To roll back before new writes, select the old volume with the **old** release and its matching configuration. Preserve both copies if any new writes have occurred and reconcile changes before rollback. Once verification succeeds, start the matching app and optional worker. **Keep the new volume selection for all future starts.** Never use `docker compose down -v` during this migration.

When reviewing an import, restore or manual prune operation, keep the same session or API key until confirmation. Start a new preview after signing in again or switching credentials.

## Monitoring and limits

Monitor `backup.job`, `backup.schedule_failed`, `backup.operation_failed` and `backup.operation`. Alert on missing or overdue successes. A cleanup failure can coexist with a successful upload. Full repository checks read the encrypted data and can incur transfer charges.

Application snapshots are limited to 1 GiB with a 128 MiB ledger limit. For destinations other than B2, each encrypted object is limited to 64 MiB and each repository directory to 100,000 entries. The restic adapter caps command metadata at 16 MiB and each process at 30 minutes. Reserve encrypted disk space for temporary plaintext archives in `DATA_DIR`. After an abrupt shutdown, inspect any `.backup-stage-*` remnants with the service stopped and remove only confirmed abandoned copies. Record the date, owner, snapshot ID, data age and recovery duration for each rehearsal.
