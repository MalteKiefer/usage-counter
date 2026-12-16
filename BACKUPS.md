# Backblaze B2 backups

Use **Settings → Backup** for a portable ledger export or to manage configured B2 jobs.
B2 is optional. It requires a disk database and restic, included in the published image.
Use one running instance per database and one writer per repository.

## What each job protects

Each job saves the **entire installation database**. This includes all properties, readings, contracts, PDFs, accounts, access grants, audit history and any previous recovery ledger.
The app takes a consistent SQLite copy including committed WAL changes, clears sessions and pending logins in the copy, rebuilds it and checks integrity and foreign keys. Restic encrypts it locally before upload. No configuration files, B2 keys or repository passwords are included. Keep those separately.

A tenant label identifies the **destination**. It does not filter properties or provide separate user access. Anyone with decryption and read access to a repository can read every property's data. Use separate installations for unrelated customer data.

## Set up one or more destinations

1. Create a private B2 bucket for each destination, or reserve distinct prefixes in a bucket. Use a lowercase S3 compatible name. Give each job a dedicated application key restricted to the intended bucket and prefix, with permission to list, read, write and delete repository objects including locks. Avoid the account master key. Use separate accounts and keys for independent destinations.
2. Enable sign in and set `AUTH_ADMIN_EMAILS` to named addresses in `OIDC_ALLOWED_EMAILS`. Only those administrators have the B2 controls. Scheduling runs on the server independently of browser access.
3. Copy [the two account example](b2-jobs.example.json) to `secrets/b2/jobs.json` and replace the regions, bucket names, prefixes and labels. For initial setup set `intervalHours` to `0` and `autoPrune` to `false`. Keep IDs stable because they select snapshots. The app reads the configuration at startup from a regular file. It rejects symbolic links.
4. Provide separate files for each key ID, application key and random repository password. For example, `/run/b2/europe/key-id` maps to `secrets/b2/europe/key-id` on the host. The Compose overlay mounts only `secrets/b2` into the app, read only. Restrict directories to their owner and make the files readable by container UID 1000 only. Use regular files of up to 4096 bytes with one value and an optional final newline. No surrounding spaces. Passwords must have at least 16 characters, including four distinct characters. Keep an offline copy in a password vault. A lost repository password cannot be recovered from B2.
5. Start with the same Compose files as usual plus the B2 overlay. To keep OCR enabled, include `-f docker-compose.ocr.yml` in the command.

```sh
docker compose -f docker-compose.yml -f docker-compose.b2.yml up -d
```

For a direct installation, set `B2_JOBS_FILE` to the absolute path of the JSON file, adapt all secret paths and install restic on the service path. The endpoint is fixed to the [Backblaze S3 compatible API recommended by restic](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#backblaze-b2).

6. In **Settings → Backup**, initialize each **empty** repository once. For an existing repository, first check access with the original password. Run a backup and a full data check. Open the snapshot preview and cancel. Rehearse the full recovery below before enabling automatic cleanup.
7. Set each interval and retention policy, then restart the app. A scheduled job with no successful run is due at startup. The scheduler checks once a minute and serializes jobs. A failed backup waits at least an hour before automatic retry. A manual backup is possible earlier. Check the last success time for **each** job.

## Job settings and retention

Configure 1 to 64 jobs in a JSON array up to 128 KiB. Unknown options, duplicate IDs and overlapping paths in the same bucket prevent startup. Job configuration and secrets belong outside source control.

| Field | Meaning |
| --- | --- |
| `id`, `tenant` | Unique permanent job ID and optional destination label |
| `region`, `bucket`, `prefix` | B2 region, private bucket and dedicated repository path without leading or trailing slashes |
| `keyIdFile`, `applicationKeyFile`, `passwordFile` | Three absolute paths inside the app, independent for each job |
| `intervalHours` | Elapsed hours since last success, 1 to 8760. Default 24. Zero means manual only. |
| `keepLast` | Minimum recent snapshots, at least 1. Default 7. |
| `keepDaily`, `keepWeekly`, `keepMonthly` | Additional UTC retention periods, defaults 7, 4 and 12. Zero disables a period. |
| `autoPrune` | Default false. Enable only after verifying recovery. |

Restic retains the union of the rules. Manual cleanup shows the full snapshot IDs scheduled for removal. Confirmation is valid for 15 minutes for that job and administrator. A changed plan requires another preview. Automated cleanup runs only after a successful backup, repository check and verification that the new snapshot is listed. It refuses to delete that snapshot. Deletion is restricted to this job's host, tag and `/usage.db` path. Reserve each repository exclusively for its job.

[Backblaze may retain hidden object versions after pruning](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#backblaze-b2). Review bucket lifecycle, retention, recovery requirements and storage charges separately. Never expire current repository objects by age. Keep an independent protected copy in case the application credentials are compromised.

## Restore a ledger in the browser

Select the job and snapshot. The app downloads and verifies the database in a private temporary directory and opens the standard ledger preview. No active data changes until you confirm replacement. Check the complete counts and documents. Replacement keeps the current accounts, clears property grants and saves one previous ledger. Review and reassign grants afterwards. The JSON size limits still apply. Use offline recovery for larger ledgers or to recover accounts and grants.

## Rehearse full recovery

Use a trusted isolated machine, a matching application version, restic and Node.js 24. Stop other writers to the repository. Supply the selected job's secrets from protected files. In this example `B2_DIR` points at the private directory of one account and the target matches the first example job. Replace the region, bucket, prefix and job ID with the actual values.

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

Select the full `id` of a reviewed snapshot from that list. Set `SNAPSHOT` to the ID, then extract into a new private directory.

```sh
recovery="$(mktemp -d)"
restic --no-cache dump "$SNAPSHOT" /usage.db > "$recovery/usage.db"
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD_FILE RESTIC_REPOSITORY AWS_DEFAULT_REGION
node server/check-recovery.js --db "$recovery/usage.db"
```

The verifier opens a self contained file read only and refuses adjacent WAL, journal or shared memory files. Check the counts against the expected backup and confirm zero sessions and login states. Test a separate working copy in an isolated instance with scheduling disabled and no public access. Verify representative readings, PDFs, account status and grants, including changes made since the backup. A restored account may require disabling again. Record the date, owner, snapshot ID, data age and recovery duration.

For an approved recovery, stop writes, preserve the current volume, restore to a fresh volume with the correct ownership and start one instance with the reviewed authentication configuration. Never mix a restored database with old sidecar files. Require a new sign in. Verify access before reopening the service and reactivating jobs.

## Monitoring and limits

Monitor `backup.b2`, `backup.schedule_failed` and `backup.operation` events. Alert on errors and missing successes within the agreed recovery window. A failed cleanup can coexist with a successful upload. The quick check verifies repository metadata, while the full check reads encrypted data and can incur transfer charges.

The adapter limits a snapshot to 1 GiB, command metadata output to 16 MiB and each restic process to 30 minutes. Allow disk space for the private plaintext copy and SQLite rebuild beside the database. Protect the volume with disk encryption. Normal completion and failures remove the staging directory. After an abrupt host shutdown, inspect any `.b2-stage-*` remnants with the service stopped and remove only confirmed abandoned copies. Keep job logs and encryption credentials separate.
