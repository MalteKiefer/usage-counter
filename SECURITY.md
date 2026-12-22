# Security policy

## Supported versions

Only the latest release receives security fixes.

| Version | Supported |
| ------- | --------- |
| 6.1.3   | yes       |
| 6.1.2   | no        |
| 6.1.1   | no        |
| 6.1.0   | no        |
| 6.0.x   | no        |
| 5.4.x   | no        |
| 5.3.x   | no        |
| 5.2.x   | no        |
| 5.1.x   | no        |
| 5.0.x   | no        |
| 4.x     | no        |

Before upgrading from SQLite, follow the [migration and recovery guide](BACKUPS.md#upgrade-from-sqlite-43). Keep the original data volume and the credentials needed for recovery in independent secure storage.

## Kubernetes

Use the [Helm installation guide](charts/usage-counter/README.md). The web service binds to loopback without SSO. A public Gateway requires SSO, a named HTTPS listener and explicit trusted proxy CIDRs. Use a dedicated namespace, encryption at rest for Kubernetes Secrets, narrow RBAC and a CNI that enforces NetworkPolicy. Do not mount the Kubernetes API token in workloads. The OCR Pod receives only the private queue and scratch space. Deny its ingress and egress, and test the policy on the actual CNI. Additional allow policies are additive.

The web Pods, elected scheduler and recovery worker must share the original 32 byte vault key. The chart copies the mounted file into a private memory volume with owner permissions. Rotating this key without migrating encrypted data would make existing credentials unreadable. Keep backup destination credentials independent of the encrypted recovery archive. Configure TLS verification on external PostgreSQL and use a direct primary connection. Transaction pooling cannot retain session locks.

Only the internal metrics port exposes aggregate HTTP counters. Do not route that port publicly. In HA mode a database promotion resets short lived rate counters and outstanding prune previews. Request a fresh preview before pruning. The [recovery runbook](BACKUPS.md#kubernetes-recovery) describes what to verify before enabling jobs.

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/MalteKiefer/usage-counter/security/advisories/new).
Do not open a public issue for security problems.

Include the affected version or commit, the steps to reproduce, and the impact as you see it.
Reports are reviewed on a best-effort basis. You will receive an answer on the advisory.

The required `analyze` check succeeds only when both the JavaScript and Python CodeQL scans pass.

B2 bucket names are limited to 63 characters. The API rejects names with four numeric labels, including values with leading zeroes, by checking the labels directly.

## Inventory data

Wood stocktakes and deliveries use the same property permissions and API scopes as tank levels and refills. Import validation rejects incompatible stock units and conflicting counter baselines. Legacy wood counters with a placeholder litre unit are migrated only when they have no ambiguous inventory data. The browser loads the plan and room illustrations from this installation. It sends no meter values to an external renderer.

## Deployment and access

- Keep the default loopback binding when sign-in is disabled. Put externally reachable deployments behind HTTPS and configure an identity provider or an authenticating reverse proxy.
- `ALLOWED_HOSTS` applies to the actual HTTP Host field. Set `TRUSTED_PROXY_CIDRS` only to proxy addresses or specific CIDRs that overwrite forwarded headers. Keep the application port unreachable from untrusted clients in this setup. Sign-in initiation and callback have separate client IP limits.
- Shared mode keeps one trusted group. Set `AUTH_ADMIN_EMAILS` to reserve global actions for named administrators. Scoped mode requires sign-in and at least one allowlisted administrator. Object roles permit reading, recording and correcting, or managing meters and deleting entries. Only administrators can create or delete properties, manage access, or export and restore backups.
- Access decisions run on the server and apply to direct API requests. A restore replaces property identities and removes their old grants. Review and reapply grants after restoring. Use the access audit to identify the actor and time for removals and administrative changes.
- Offboard users in the identity provider and in Usage Counter. An administrator can disable a local account, revoke all sessions and clear its object grants. Remove a configured administrator from `AUTH_ADMIN_EMAILS` and the sign-in allowlist before restarting and disabling the old account. SAML uses the primary email as its local identity, so complete offboarding before reassigning an address.
- Protect PostgreSQL, the legacy SQLite source, local recovery copies, plaintext exports and staging space with filesystem permissions and disk encryption. Use a consistent SQLite snapshot for a legacy volume migration.

The in-app water reading review checks administrator access before exposing findings or
applying corrections. The command-line water reading migration opens the database read-only for preview. Applying a reviewed
plan requires local database access and creates a verified private application archive before
writing. Store that snapshot outside build inputs and protect it like the live database.

Settings navigation and search use the same role checks. A direct link to a hidden section falls back to Appearance.
The server continues to check authorization on each request. The browser stores only the display choice
`compact` or `normal` in `usage-density`. This value is independent of account access and API credentials.

## PostgreSQL and API access

The Compose database has no published port. Its image in `postgres/Dockerfile` starts as the postgres user with all capabilities dropped, a read only root filesystem and temporary socket and scratch directories. It excludes the root privilege switching helper. Use a fresh volume for a major upgrade and validate the [restored database](BACKUPS.md#upgrade-postgresql-18-to-19) before reopening writes. Its application role cannot create databases or roles and has no superuser or replication permission. Keep the [Compose secret](https://docs.docker.com/compose/how-tos/use-secrets/) in a private host directory. For an external database use a dedicated role, authenticated TLS with server identity verification, and a protected connection string. Prevent parameter and statement logs from recording personal data. Stop old writers before importing a standalone SQLite backup. A failed import rolls back data changes. Preserve the source until the migrated records and a separate recovery have been checked.

Reads use a [repeatable PostgreSQL snapshot](https://www.postgresql.org/docs/19/transaction-iso.html) so permission checks and returned records agree. Ledger changes lock the generation row, check authorization and reject missing or stale generations. A generation detects ledger replacement. It cannot resolve ordinary competing edits. Use explicit expected values, preview identifiers and delivery operation IDs where supported.

Personal keys require interactive sign in. The server stores a SHA 256 digest of a random 256 bit secret, its display prefix, identity binding, scopes, last use, expiry and revocation metadata. A key is disclosed once. Use one key per integration, a short lifetime and the narrowest property and permissions. Do not send tokens in URLs or store them in browser storage, source code, prompts, screenshots or logs. Swagger loads locally and does not persist authorization. Revoke a suspected key immediately. Disabling an account also deletes its keys. Signing out of an interactive session does not disable a separate automation key.

Only explicitly listed path and method combinations can use Bearer authentication. Storage, backup and account administration scopes require a named administrator at issuance and on every use. Removing the last administrator from `AUTH_ADMIN_EMAILS` in shared mode disables those delegated actions. Interactive shared access still treats everyone as an administrator. Only a named administrator can revoke another account's keys through **Settings → Access → Revoke API keys**. Keep a named administrator available for emergency revocation. Revoke browser sessions separately when appropriate. Review the audit history after either action.

CSV imports, ledger replacement and manual repository pruning require the same session or token for preview and confirmation. A changed credential requires a fresh preview. The gateway checks credentials and permissions before buffering large document and restore requests. It releases the database connection while the body arrives and checks access again before writing.

A ledger replacement or applied water migration changes the generation and revokes every property scoped token. Review permissions before issuing replacements. Only the ledger replacement clears property grants. An unrestricted key can reach properties newly granted to its owner. Backup privileges can expose the entire ledger including contracts. Managing backup destinations can also send copies to another account. Reserve these permissions for trusted operators. Treat imported data, document text and names as untrusted input. Require review before a client executes a destructive or costly action.

The API limits request sizes, request rates and simultaneous large uploads. It rejects ambiguous authorization headers and validates the origin of browser writes. Proxy limits should also cover connection counts and deadlines. Keep Swagger and the schema behind the same private boundary as the application. See [OWASP REST guidance](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html) for deployment checks.

## Energy price sources and tariffs

The browser calculates electricity and heat balances from the selected property's readings and tariffs. The server checks recorder access for each meter in a batch and rejects the whole batch if any observation fails validation. The same note is stored with every reading entered together. Include only information appropriate for everyone who can view the property.

The server downloads published German averages over HTTPS from fixed European
Commission and Eurostat endpoints. It sends no account details, meter data, addresses
or postcodes. Outbound requests have time and size limits. The heating oil parser
reads the required spreadsheet members in memory.

Viewers can see the tariffs returned with a meter. Changing tariffs and accessing PDF documents require property manager access. Managers can still replace or remove a legacy tariff attachment. The new library stores multiple original PDFs. Deleting the parent meter or property also removes its local documents. Back up the entire ledger first. The app checks PDF framing and size and serves PDFs as sandboxed attachments. Treat files as untrusted even after recognition.
It stores the original bytes locally without sending them to price providers.
Tariffs and PDFs are included in backups. Protect all copies, including those created before upgrading.

The optional Compose OCR worker runs with a read-only root filesystem, a private
temporary filesystem, resource limits and no network or access to the app database.
It exchanges jobs with the app through a dedicated private spool. OCR extracts
only suggestions with short excerpts, and the tariff form requires a separate save.
Treat the spool as sensitive temporary storage. Keep it off shared or public paths
and restrict access to the application and its worker.

## Document destinations and review

The library accepts at most 2 MiB per PDF. Its contents, filenames and reviewed values are private ledger data. Treat OCR excerpts as untrusted text. The application does not execute instructions from a PDF. OCR can suggest a value but cannot post a delivery or change a price. The API requires explicit confirmation, a current generation and manager access. A delegated review also requires both `documents:write` and `ledger:write`. A submitted OCR revision must match the current ready job. The write transaction checks the document and records the review once. Review a potential duplicate delivery before recording it by other means.

A named administrator configures shared storage targets through `/api/admin/storage`. Every provider uses the same permissions. Property managers see enabled destination names when they choose a location for their own documents. Keep names free of sensitive information. Provider credentials and repository passwords are encrypted with the local vault key and omitted from responses and portable exports. Keep the key and database separately protected. A compromised running application can use both.

Unrestricted administrator tokens with `storage:read` can see hostnames, usernames and other connection details. The separate `storage:manage` scope allows editing destinations and credentials, testing connections and provisioning private buckets. Reserve it for trusted operators. Storage management alone cannot run or restore a backup. Backup tokens can use existing targets for jobs without gaining access to connection settings. Earlier backup scopes no longer authorize changes to Backblaze accounts and buckets. No token receives new scopes during migration.

A document or backup job prevents local removal of its destination. Disconnecting an unused target preserves objects on the provider. Keep independent copies of credentials for recovery. A disabled destination stays unavailable for transfers until reactivated.

External copies use AES 256 GCM with a fresh nonce and authenticated document and destination IDs. The remote object has a random name. The provider can still observe sizes, prefixes and transfer times. Each write must pass a ciphertext readback. A remote download checks authentication and the original SHA 256 digest. Failed checks never silently substitute the local PDF. See [provider setup and recovery](BACKUPS.md#document-storage-and-recovery).

The connectors reject private, local and mixed public and private address results. They connect to a validated address, check HTTPS certificates or a pinned SSH host key, and do not follow redirects. Restrict outbound access at the network boundary as well. Limit provider privileges and avoid shared storage accounts where possible. Use separate prefixes for backups and document copies. SFTP uses password authentication with a pinned host key and does not request local SSH identities.

## Authentication and diagnostics

Google Workspace OpenID Connect verifies the token signature, the issuer, the hosted domain and the verified email. SAML verifies a signed response against locally configured, time-valid signing certificates and binds the request to the browser. SAML accepts overlapping keys from a second metadata file only for the same identity provider. The application rejects XML parser warnings in SAML documents and price workbooks. Raw parser diagnostics stay out of authentication logs.

HTTPS OpenID Connect uses host-only secure cookies. Existing HTTPS browser sessions from older versions require one new sign-in. Account information and preferences stay in the local database. API responses use a private no-store policy.

A failed sign-in produces a random reference that appears in the application and in the server log. The structured log includes the provider, phase and a bounded reason. It omits passwords, user addresses, authorization codes, tokens, assertion XML and request query strings. The authenticated administration view exposes the expiry of usable SAML signing metadata.

## Recovery controls

Browser exports default to AES 256 GCM with a fresh salt and IV. The browser derives a key using PBKDF2 with SHA 256 and 600000 iterations. The password stays in the browser. The API transfers plaintext ledger JSON and requires a protected transport. Use HTTPS. Anyone with an unencrypted export can read its PDFs and tariffs. A restore preview binds the current ledger and grants, submitted bytes, user and expiry. Confirm only after reviewing all affected data. One preceding ledger remains in PostgreSQL.

[Remote backup jobs](BACKUPS.md) use client side restic encryption. Every repository contains all properties, accounts and access history. Application archives exclude active sessions, pending logins, API tokens, storage credentials and job configuration. Saved provider keys and repository passwords are encrypted individually with AES GCM and a private key outside PostgreSQL. Protect this key separately from the database, and retain repository passwords independently. Use independent credentials and passwords, restrict the secret mount, and protect the plaintext staging volume. Require named administrators for interactive cloud operations. Keep an independent copy beyond the reach of the application. Assign a recovery owner, maximum acceptable data age and recovery time. Rehearse restores in isolation and record the results.

B2 uses the native restic S3 backend. Other targets expose a single repository to restic through a temporary loopback listener. A random capability authorizes one operation. Cloud credentials stay in the application. The listener restricts names, object sizes and paths. Only locks created in that operation can be released outside cleanup. Snapshot, pack and index removal requires a confirmed cleanup plan or an explicitly enabled automatic policy. Reserve a separate folder for every repository, including across provider aliases that resolve to the same storage. Disabling a target suspends its scheduled jobs and blocks manual transfers. Monitor overdue backups independently.

The optional [external backup service](BACKUPS.md#external-storage-recovery) executes an operator supplied reader in the running application container. Install only reviewed files in a directory writable exclusively by root. Access to Docker is privileged. Only the outer restic service loads the server B2 credentials. The application opens its own encrypted provider settings and authenticates linked objects in memory. The reader never submits a write to a source repository. Disable a storage target to suspend its transfers. Setting a job interval to zero only disables the application schedule. Monitor the host service for a missing or unstable index, failed sources and unexpected disabled sources. A successful run may skip disabled sources.

Keep each server snapshot private. Archive names, object sizes, identifiers and timestamps are sensitive even when the objects themselves are encrypted. Restore to a new private directory on a trusted host. Verify the outer snapshot, the manifest and the inner repository independently. Recovery requires the original application key for document copies and the original repository passwords for snapshots. A checksum alone does not establish authenticity.

## Runtime security updates

Release 6.1.0 requires Alpine 3.25 packages `sqlite-libs>=3.54.1-r1` in the application image and `krb5-libs>=1.22.4-r0` in the Compose PostgreSQL image. Both images also require `busybox`, `busybox-binsh` and `ssl_client` from BusyBox 1.38.0-r13 or later. These three security fixes are the only exceptions to the seven day update window for this release. Rebuild both images when upgrading from source. If a mirror lacks a required package for your architecture, wait for the signed package before rebuilding.

## Operational checks

* After switching meters, verify that the drawing, detail link and reading form refer to the selected meter and that unsaved values from the previous meter are absent.
* Confirm the actual listener, HTTPS origin, proxy trust, Google application assignment and named administrators after deployment. The `access.policy` startup event reports counts and a warning for private network mode or unrestricted shared administration. Review grants after replacements. Access history retains old and new roles and a ledger reference for new events. Retention defaults to unlimited. A nonzero `ACCESS_AUDIT_RETENTION_DAYS` deletes older records at startup and daily.
* Monitor failed logins by provider, phase and reason. Correlate early SAML errors via `X-Login-Reference`. Alert on `auth.signing_keys_expiring` and `auth.signing_keys_unavailable` at startup and hourly. Rotate certificates before the last usable key expires. Keep callback bodies, cookies, query strings and user addresses out of logs.
* Alert on failed `backup.operation` and `backup.job` events, missed jobs and failed checks. Limit access and retention for operational logs independently. Check the OCR worker with `python -m backend.ocr_worker --healthcheck`. Investigate stale heartbeats, queue age and repeated failures. Monitor `prices.refresh` for stale periods and feed failures.
* The release workflow checks health, routes, OCR, restic, the image scan and build provenance on the candidate digest before promotion. It compares every published tag with that digest. The weekly **Dependency advisories** workflow includes development tools and unfixed high and critical image advisories. Set the repository variable `USAGE_COUNTER_DEPLOYED_DIGEST` to the deployed `sha256:…` digest. Otherwise the workflow checks the latest stable release. Assign each alert an owner, a decision and a remediation date.
