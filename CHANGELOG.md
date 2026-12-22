# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [6.1.3] 2026-12-22

### Security

* Release `REPEATABLE READ` snapshots before remote I/O and during `reauthorize()` on `GET` endpoints so mid-request session or token revocations, role removals, generation rotations and storage target edits take effect immediately.
* Match migrated root OIDC issuer trailing-slash aliases and compare email addresses case-insensitively across sign-in, disablement and access administration so disabled accounts cannot bypass sign-in or split identities.
* Join all `X-Forwarded-For` headers when resolving the client address behind trusted proxies.

### Fixed

* Accept `setgid` (`0o2700`) directories inherited from Kubernetes `fsGroup` in the OCR spool and Restic staging checks, and allow the read-only Helm backup CronJob to run without requiring an active streaming replica.
* Evict the oldest completed OCR spool entries once all 64 slots are filled while keeping the six-job pending concurrency limit.
* Keep concurrent document library uploads in the shared upload pool instead of rejecting them as busy restores, handle client disconnects cleanly without 500 errors, allow auth lifecycle transactions when a prior session expired, and tolerate minor clock skew across HA replicas.
* Canonicalize IPv6 and default `:443` endpoints plus AWS S3 aliases in storage overlap checks, preserve saved SFTP passwords when omitting the default port on edits, allow double-escaped `backup_state.recovery` lines in archives, roll back fresh dry-run archive imports cleanly, report all CSV import rows below the running maximum, and allow `scripts/external_backup.py` to run with `STORAGE_MASTER_KEY_FILE` without `DATA_DIR`.
* Added the missing `err.auth.origin` translation, localized approximate gauge values in history tables, fixed active view labels in the energy toolbar, gated oil tank chart mode on non-null levels, enabled live reading preview for natural gas meters, and fixed water-migration banner/checkbox styles, destructive settings button styling and dark-room error contrast.

## [6.1.2] 2026-12-21

### Changed

* Updated FastAPI to 0.168.0 and set the minimum versions of PyJWT and psycopg to the versions already in use, 2.15.1 and 3.3.10.
* Updated the development tools to Ruff 0.17.7, ESLint 10.17.0 and Vite 8.4.3.

## [6.1.1] 2026-12-21

### Fixed

* Switching from a tank or fuel store to another meter now removes the previous house drawing and its controls, including when returning to the dashboard.

## [6.1.0] 2026-12-18

### Added

* Added a versioned Helm chart for replicated web and scheduler services, CloudNativePG or external PostgreSQL, offline OCR, SSO, TLS routing, autoscaling and monitoring.
* Added encrypted B2 recovery jobs that verify the database dump and configuration and optionally preserve external documents and repository histories.
* Added Kubernetes integration tests for scheduler handoff, OCR isolation, encrypted recovery, upgrades and switching the primary database across three worker nodes.

### Changed

* PostgreSQL coordinates recovery operations, one time prune approvals and HA request limits. Replicas share authenticated import and restore previews. Docker Compose keeps the embedded scheduler.
* The OCR worker finishes the current document on termination before handing off the queue.

### Security

* Update BusyBox, its shell and SSL client in both runtime images to address CVE-2026-124747.
* Require patched Alpine libraries for SQLite in the application image (CVE-2026-119586) and Kerberos in the Compose PostgreSQL image (CVE-2026-137717).

## [6.0.0] 2026-12-17

### Changed

* Documents and encrypted backup jobs now share one list of storage targets for Backblaze B2, S3, Dropbox, WebDAV and SFTP. Backblaze account and bucket setup is available inside the target editor.
* Existing direct bucket jobs migrate on startup. Job history, schedules, paths, passwords and external backup identities are preserved. Unused targets can be unregistered locally.
* API clients must use [the storage routes](README.md#storage-api) and submit a `storageId` for every job. The previous `/api/admin/b2` routes have been removed. Backup events now use `backup.job` and include the provider.
* New administrator scopes `storage:read` and `storage:manage` control connection settings for all providers. Backup scopes now cover jobs and recovery only. Existing keys do not gain permissions.

## [5.4.0] 2026-12-17

### Added

* Added cumulative kWh registers for photovoltaic generation, grid export, heat pump electricity, heat pump output and solar thermal collectors. Read multiple registers together and review their tariffs and documents separately.
* Added property balances for electricity and heat using shared reading times, including self sufficiency, pump performance and net electricity cost where data permits.

### Changed

* Reworked the overview with direct meter selection, month navigation and playback of measured intervals. Flow animations respect reduced motion preferences.
* Preserved the selected meter when returning to the overview in properties without renewable energy registers.
* Extended PostgreSQL meter and tariff checks on startup. Existing readings and ledger backup format 6 remain unchanged.

### Documentation

* Clarified meter navigation, measured rates, CSV access and water review. Documented API permissions, key revocation, external backup coverage and the checks used in CI.

## [5.3.0] 2026-12-17

### Added

* Added optional server backups for encrypted external document copies and full restic repository histories. Each enabled source is archived independently, with an encrypted run index, read only verification and an offline recovery tool.
* Published the host scripts and systemd templates in a separate signed bundle. Existing app installations require no database changes.

## [5.2.0] 2026-12-17

### Added

* Added searchable PDF libraries per main meter for invoices, contracts and delivery receipts. Local recognition suggests providers, quantities, units, totals, dates and tariff components. Reviewed changes require explicit confirmation.
* Added encrypted document copies with readback verification for B2, S3 and compatible endpoints, Dropbox, WebDAV and SFTP. Administrators can manage private B2 buckets independently of backup jobs.
* Added document management and review endpoints to OpenAPI. Portable format 6 restores original PDFs and review history locally and accepts formats 1 through 5.
* Added encrypted jobs for every configured storage target. B2, S3, Dropbox, WebDAV and SFTP support schedules, integrity checks, snapshot previews, recovery and retention. Existing B2 jobs retain their settings.

### Fixed

* New deliveries cannot exceed the configured capacity or the recorded stock immediately after delivery. A document cannot post a second delivery for the same meter, minute and quantity.

### Security

* Restricted destination configuration to interactive named administrators. Added credential sealing, address checks, SSH host verification and separate prefixes for documents and scheduled backups. Linked paths are protected against edits and disabled targets pause their jobs.

## [5.1.0] 2026-12-17

### Added

* Search the settings available to your account with `⌘ K` or `Ctrl K`. Preview dates, readings and costs before saving and choose row spacing for this browser.

### Changed

* Open settings over the current view and return to an unfinished reading when you close them. On phones, the gear opens the section list first.
* Manage properties and meters separately. Garden meters appear under their main meter. Administrators can open Backblaze B2 directly from settings.
* Use more compact navigation, forms and history controls. The house illustrations and charts are unchanged.

## [5.0.0] 2026-12-17

### Changed

* **Breaking storage change.** PostgreSQL 16 or newer replaces SQLite. Compose runs PostgreSQL 19 with a private network, restricted application role and a separate persistent volume. Create the password file and follow the [upgrade procedure](BACKUPS.md#upgrade-from-sqlite-43) before switching. The optional importer validates a standalone SQLite snapshot and records a successful migration once. Sign in again after migration.
* FastAPI on Python 3.15 now serves the React client, browser API, access controls, sign in, tariffs, price data, CSV, water review, OCR and recovery. Keep existing API paths and JSON ledger formats. Node.js is needed only for development, frontend builds and checks.
* Replace application SQLite snapshots with portable archives. Preserve the Restic object name for existing repositories. Keep deployment credentials and a native PostgreSQL backup separately.
* Use Node.js 26 for frontend builds, HTTPX2 for outbound requests and a seven day npm release window. Refresh Vite, transitive packages, CI runners and CodeQL.
* Put measured consumption, tank range and cost estimates together. Group meters by utility, offer compact history on small screens and preview the property date in settings. Use the last paid oil price as a dated fallback when no market price is available.

### Security

* Check numeric labels in B2 bucket names directly, avoiding regular expression backtracking while preserving the previous naming restrictions.
* Restrict delegation to listed operations. Backup and access scopes require a named administrator. Let named administrators revoke an account's keys separately from its sessions.
* Check access before buffering large uploads and again on use. Bind CSV, restore and manual prune previews to the same credential.
* Run PostgreSQL as an unprivileged user without gosu in a read only container. Scan its runtime in CI and document a separate volume for major upgrades.

### Fixed

* Include the local house plans and room illustrations in the production image. Verify every scene through the running web server before publishing an image.
* Read ISO date strings as well as Excel day numbers in the European Commission oil bulletin. Reject ambiguous, invalid and future dates.

### Added

* Navigate from a property plan to a detailed timeline. Inspect calendar months, individual garden meters and the household water balance. Group four or more branches in a list.
* Record wood deliveries and stocktakes in kilograms for pellets or stacked cubic metres for firewood. Derive consumption from stocktakes where a cumulative counter is unavailable. Keep earlier counter values and include inventories in backup validation.
* Manage multiple Backblaze B2 accounts, private buckets and encrypted jobs from Settings. Check connections, configure retention, review pruning and preview restores. Migrate existing job files once if needed.
* Issue expiring personal API keys in Settings with individual permissions and optional property restrictions. Display each secret once and allow immediate revocation. Include local Swagger UI, OpenAPI JSON and an automation context endpoint.
* Test PostgreSQL migration, recovery, authorization, encrypted backups and document processing. Include Python in CI, dependency checks and CodeQL. Require both language scans for the existing branch protection check.

## [4.3.0] 2026-12-16

### Added

* Schedule encrypted Backblaze B2 backups with independent accounts, buckets, paths, credentials, passwords and retention policies. Review snapshots, check repository data, preview cleanup and recover the ledger from Settings. The [recovery guide](BACKUPS.md) covers full SQLite recovery and restore drills.
* Encrypt downloaded backups in the browser by default. Display document counts and the impact on property grants before restoring.
* Show paginated access history with role changes and ledger references. Configure optional audit retention and monitor signing certificates, OCR health, backup outcomes and public price refreshes.
* Run weekly advisory checks and test the exact candidate image, including isolated OCR and encrypted backups, before promoting release tags.

### Fixed

* Update the XML parser to 0.9.12 and keep strict validation of Google SAML metadata, login responses and oil price workbooks.
* Require an explicit choice for ambiguous quantities and preserve precise water readings. Check existing measurements before assigning a property's first time zone.
* Require a fresh restore preview for changed files, records, grants or expired confirmations. Reject format 5 backups without an explicit document list.
* Deduplicate delivery retries, limit water corrections to 500 per batch, explain CSV split limits and preserve exact tenths in refill estimates.
* Clear private views after session loss and recheck permissions when returning to the app. Refresh market quotes on long running screens and distinguish current tariffs from historical prices.
* Keep the container readable for the application user when building from a checkout with restrictive permissions.

## [4.2.2] 2026-12-11

### Added

- Sort and filter individual columns in history, trend tables and backup previews. History cards also offer mobile sorting controls.

## [4.2.1] 2026-12-11

### Fixed

- Remove the previous settings content when switching sections.

## [4.2.0] 2026-12-11

### Added

- Extract tariff suggestions from text and scanned PDFs using a local OCR worker. Show a short source excerpt and require review and explicit saving before applying any changes.
- Configure tariffs for power, drinking water, wastewater, wood pellets and split firewood. See estimated charges for measured periods and the cost components that make up the estimate.
- Attach a private PDF contract to a primary meter. Backup format 5 preserves documents and tariffs and can restore previous formats.
- Track wood pellet consumption in kilograms and split firewood in stacked cubic metres.

### Changed

- Show tank level and estimated costs above the full-width consumption history, with measurement details available on demand.

## [4.1.0] 2026-12-11

### Added

- Fetch German household reference prices for heating oil from the European Commission and for natural gas from Eurostat. Display the source and reporting period with cost estimates.
- Estimate a tank delivery by volume and natural gas costs from a saved tariff and measured consumption. Export and restore gas tariffs in backup format 4 while retaining support for older backups.

## [4.0.1] 2026-12-11

### Added

- Offer administrators an in-app migration review after upgrade when historical water readings look unusual. Apply selected fixes in one transaction after saving a verified SQLite snapshot. The command-line review remains available.

### Fixed

- Read a single comma or point as the decimal mark for water readings in every number format. Preview the stored counter and confirm a likely litre-to-cubic-metre mix-up. Flag plausible decimal mistakes in the water overview and history.
- Show measured volume and duration for water intervals shorter than one hour. Omit their extrapolated daily rates from the overview, history and trend.

## [4.0.0] 2026-12-11

### Breaking

- Data writes require the current `X-Data-Generation` response header. The web app sends it automatically. After a restore, clients must refresh records before retrying a write.
- New backups use format 3. Restoring version 1 and version 2 backups remains supported.
- HTTPS OpenID Connect sessions use host-only cookies. Browsers sign in once after upgrading.

### Added

- Scoped property roles, account offboarding, session revocation and an access audit for administrators.
- Detailed Google sign-in diagnostics with a user-facing reference and bounded server log reason codes.
- Backup preview with record counts and a recovery snapshot of the previous data.
- Per-property time zones, UTC measurements and explicit selection during an ambiguous clock change.
- Transaction currencies on refills, posting of corrected readings, and CSV export and previewed merge.
- Labels and separate values for gauge measurements, counter estimates and current oil projections.

### Fixed

- Authenticate and authorize before parsing restore requests. Bound restore size, duration and concurrency. Keep restore checks and the data generation change in the replacement transaction.
- Share chronology constraints across regular writes and restore, and prevent backup IDs from exhausting the supported identifier range.
- Guard legacy upgrades with an SQLite snapshot and keep protected API results out of shared caches.
- Respect configured proxy boundaries, use independent throttles for sign-in initiation and callback, and validate active SAML keys during login.
- Render confirmation dialogs as centered, opaque panels, including in the backup flow. Preserve cancellation and focus behavior.
- Show selected and measured periods independently, clarify sparse data states, and surface reading errors beside the affected input.

### Changed

- Promote release image tags only after verifying the signed source, successful main-branch checks and image attestation. Allow digest-pinned deployments and constrain Docker build inputs.
- Improve mobile history, first meter setup, the settings draft and chart tables. Display histories as lines or tables.


## [3.1.0] 2026-12-11

### Added

- Google Workspace OpenID Connect sign-in with a hosted-domain check and the existing email allowlist.
- Google Workspace SAML sign-in with signed responses, request correlation and the same email allowlist.

### Fixed

- Use browser wall time for date input and future-date validation. Keep reporting windows and chart labels consistent across daylight saving changes.
- Display measured oil and LPG tank levels without requiring earlier refills or counter readings. Keep gas counter values in cubic metres and avoid projecting LPG tank levels from incompatible units.
- Include every linked water sub-meter in combined readings and split consumption. Show ordinary usage for water meters without children.
- Keep readings and edits scoped to the selected property while requests are pending. Display API errors and allow keyboard users to leave dialogs predictably.
- Preserve IDs and tank ownership when migrating legacy data. Reject new counter entries that contradict saved refills, and validate backup rows without scanning every reading per refill.
- Recheck the OIDC allowlist for existing sessions and recover from invalid stored preferences.
- Update the Node 24 container to its security release and align all CodeQL action pins. Group future CodeQL updates so initialization and analysis advance together.
- Probe an anonymous route on the configured container port and test container startup in CI.
- Serve direct links to application pages when the server runs from a hidden directory.
- Apply a shared rate limit to production frontend assets and direct page links.

### Changed

- Refresh eligible npm dependencies and GitHub Actions. Pin the Trivy CLI to v0.77.0 and keep the seven-day cooldown for routine Dependabot updates.
- Load the chart library separately from the initial application bundle.
- Reject malformed digit grouping and numeric overflow in entry forms.
- Consolidate meter summaries around measured consumption, exact coverage, daily rates and a comparison with the preceding interval.
- Replace bar and area charts with time-scaled lines and a paginated table. Show water splits only where the readings support them.
- Redesign the application around dedicated overview, meter, history and settings pages. Keep the active property in view and show live format previews before saving display preferences.

## [3.0.2] 2026-11-08

### Fixed

- Confirmation dialog: focus returns to the control that asked, a question is answered when the dialog closes or the app unmounts, and the dialog is labelled by its question.

## [3.0.1] 2026-11-08

### Fixed

- Deletes and backup restore use the app's own confirmation dialog instead of the browser's native one.

## [3.0.0] 2026-11-08

### Breaking

- API: tank size is set with `PUT /api/meters/:id`. Refills and gauge values use `/api/meters/:id/refills` and `/api/meters/:id/tank-levels`.
- API errors are `{ error: <code>, params }` instead of German text. Clients must translate the codes.
- Backup format is version 2. Version 1 backups are still restored.
- Preferences: `numbers` is replaced by `locale`. Stored preferences are converted on read.


### Changed

- Languages, number formats, currencies and units are defined in one place (`src/lib/locale.js`, `src/lib/units.js`). Adding a language means one file in `src/i18n/` and an entry in `LANGUAGES`.
- Preferences: `numbers` is replaced by `locale` (a locale tag such as `de-DE`), and `currency` is new. Stored preferences are converted on read.
- Money, dates, numbers and unit names follow the chosen locale and currency. Weekday names come from the locale.
- The API answers errors with a code and parameters (`error`, `params`) instead of German text. The client translates them, so an API client has to do the same.
- Server log and startup messages are in English.

### Added

- Serial number (Zählernummer) for water, power and gas meters, editable per meter.
- Gas meter kind. Gas can be supplied directly (readings, like water) or from a LPG tank.
- Meters can be edited (name, serial number, tank size).
- Gas tanks have a density (kg per litre, default 0.54). The tank card shows the size in the other unit as well.
- Gas tanks take their size, refills and gauge values in litres or kilograms (`tank_unit`). Oil tanks stay in litres.

### Changed

- Tanks belong to meters, not objects. Oil and gas meters hold the tank size, refills and gauge values.
  Existing databases are converted on start: an object's tank moves to its oil meter, and an oil meter is created when an object has tank data but none.
- API: tank size is set with `PUT /api/meters/:id`, refills and gauge values use `/api/meters/:id/refills` and `/api/meters/:id/tank-levels`.
- The refill field `liters` holds the amount in the tank's unit (litres or kilograms).
- Backup format is version 2. Version 1 backups are still restored and converted.

## [2.1.1] 2026-11-08

### Fixed

- Sign-in: callback is bound to the browser that started it (login CSRF).
- Sign-in: sign-in routes are rate limited (CodeQL).
- Sign-in: signing in again ends the earlier session of the same browser.
- Session response is `no-store`. Session lookup runs only for API and auth paths.
- Preference changes are saved in order.
- Failed profile picture fetch keeps the earlier picture.

## [2.1.0] 2026-11-08

### Added

- Sign-in with Pocket-ID (OpenID Connect, PKCE). Enabled with `OIDC_ENABLED=true`.
- Only the mail addresses in `OIDC_ALLOWED_EMAILS` can sign in. The list is required when sign-in is enabled.
- Language and number and date formats are stored per account when signed in.
- `SESSION_DAYS` sets how long a sign-in lasts (default 7).

### Security

- With sign-in enabled, every API call needs a session. Writes from other origins are refused.
- Session tokens are stored only as hashes. Profile pictures are fetched from the issuer only, with a size limit.

## [2.0.0] 2026-11-08

### Changed (breaking)

- The database file is `usage.db` and the variable is `DB_PATH` (was `oil.db` and `OIL_DB`).
- The Compose data volume is `data` (was `oil-data`). Copy existing data once, see README.

### Added

- Settings are read in one place and validated at start-up. New variables: `BACKUP_LIMIT_MB`, `OIDC_*`.
- Secrets can be read from files via `NAME_FILE`.
- Prepared single sign-on settings for Pocket-ID. Login is not active yet.
- `.env.example` documents all settings.

## [1.2.0] 2026-11-08

### Added

- Redesigned README with badges, feature overview, quick start and security notes.
- Backup export and restore share a 25 MB limit, so every exported backup can be restored.

### Fixed

- Restore applies the same checks as the API: limits, tank size and meter order.
- Restore checks refill meter values against readings in time order, not in the order rows are listed.
- Restore answers malformed entries with a client error instead of a server error.
- Restore body limit is 25 MB and export is capped at the same size.
- Backup download no longer revokes its object URL before the browser starts the download.
- The app title is a top-level heading again.
- Dialogs move focus into themselves and return it on close. Escape closes the menu.

## [1.1.0] 2026-11-08

### Added

- Backup of the whole database as a JSON file, and restore from such a file. Restore replaces all
  data in one transaction and checks every row and reference first.

### Changed

- Object and meter management, backup and settings sit in one menu in a sticky app bar.
- Management panels open as dialogs that close with Escape or a click outside.
- Layout works on phones and tablets without horizontal scrolling.

### Fixed

- Numbers typed with a dot in German browsers were read as thousands, for example 816.613 became 816613.
- Dependency alert for minimatch (development dependency, GHSA-g3hv-75wg-m249) resolved by override.

## [1.0.1] 2026-11-08

### Changed

- The runtime image no longer ships npm and corepack.
- The base image is pinned by digest.

## [1.0.0] 2026-11-08

### Added

- Objects (for example houses) with any number of meters: heating oil, water, power.
- Garden meter as a sub-meter behind a water meter, with house and garden shares.
- Readings with consumption per interval, per day, cumulative, per month and per weekday.
- Tank level estimate from refills, meter readings and gauge values, with a range forecast.
- Refills with amount, price and tank level after delivery.
- Atomic saves for several meters read at the same moment.
- German and English interface, number and date formats chosen per browser.
- Docker image, Docker Compose file and CI with lint, tests, image scan and workflow lint.
