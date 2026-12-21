<div align="center">

# 🔥 Usage Counter

**Self-hosted tracker for electricity, heat, water, gas, heating oil, pellets and split firewood.**
See how much you used, what it may cost and when to refill. Keep readings, tariffs and contract PDFs together for each property.

[![CI](https://github.com/MalteKiefer/usage-counter/actions/workflows/ci.yml/badge.svg)](https://github.com/MalteKiefer/usage-counter/actions/workflows/ci.yml)
[![CodeQL](https://github.com/MalteKiefer/usage-counter/actions/workflows/codeql.yml/badge.svg)](https://github.com/MalteKiefer/usage-counter/actions/workflows/codeql.yml)
[![Release](https://img.shields.io/github/v/release/MalteKiefer/usage-counter?sort=semver&color=ff8a3d)](https://github.com/MalteKiefer/usage-counter/releases)
[![License: MIT](https://img.shields.io/github/license/MalteKiefer/usage-counter?color=4fd1c5)](LICENSE)
[![Container](https://img.shields.io/badge/ghcr.io-usage--counter-2496ED?logo=docker&logoColor=white)](https://github.com/MalteKiefer/usage-counter/pkgs/container/usage-counter)
[![Node](https://img.shields.io/badge/node-%3E%3D26-339933?logo=node.js&logoColor=white)](package.json)

[**Quick start**](#-quick-start) · [**Kubernetes**](#kubernetes) · [**Features**](#-features) · [**Configuration**](#%EF%B8%8F-configuration) · [**Security**](#-security) · [**Changelog**](CHANGELOG.md) · [**Contributing**](CONTRIBUTING.md)

</div>

---

## ✨ Features

| | Feature | What you get |
|:-:|---|---|
| 🏠 | **Objects** | Houses or flats, each with any number of meters |
| 🛢️ | **Heating oil** | Readings, refills with price per litre, gauge values |
| 💧 | **Water** | Main meter with optional garden sub-meters, including house and combined garden shares |
| ⚡ | **Electricity** | Grid imports, photovoltaic generation, exports and self consumption |
| | **Heat** | Heat pump electricity and heat output, performance factor and heat from solar collectors |
| | **Gas** | Cumulative gas readings, a natural gas tariff, and optional LPG tank records |
| | **Wood fuels** | Deliveries, stocktakes and optional cumulative consumption for pellets in kilograms and split firewood in stacked cubic metres |
| | **Costs and contracts** | Oil delivery estimates, tariffs for metered utilities and wood fuels, and private PDF attachments |
| | **Documents** | Search invoices, contracts and deliveries, review local OCR and store encrypted copies in B2, S3, Dropbox, WebDAV or SFTP |
| 📈 | **Overview** | Measured consumption, average per day and a comparison with the preceding interval |
| 〽️ | **Trends** | Time-scaled lines for daily rates and tank levels, with exact values in a table |
| 🎯 | **Tank forecast** | Estimated tank level and the date the oil runs out |
| 🗓️ | **Periods** | Calendar months, 30, 90 or 120 days, one year or all data |
| 💾 | **Backup** | Encrypted ledger exports and optional [scheduled backups](BACKUPS.md) to B2, S3, Dropbox, WebDAV or SFTP with independent retention and recovery |
| | **API** | Scoped personal tokens, Swagger UI and OpenAPI JSON for browser and automation clients |
| 🌍 | **Languages** | German and English, number and date formats per account or browser |
| 🐳 | **Docker** | Published image on GitHub Container Registry for every release |

Set the time zone in each property's settings. New readings in configured properties store a
UTC instant and display in the property's time zone. The form distinguishes both occurrences of a
repeated local time and rejects times skipped by a clock change. Older rows keep the original
clock reading. Set the property's time zone to enable UTC entry for future observations.
Period totals use complete intervals between readings and show their actual dates. For properties
with a time zone, daily rates use elapsed duration.

Choose a property in the header. In **Overview**, select a meter or switch between the available views. Choose a period or step through the recorded months.

* **Overview** shows the change between readings. The daily rate is an average over the measured interval. Play, pause or step through the intervals to compare them. Animation speed illustrates relative activity. It cannot measure instantaneous flow. The display respects the system preference for reduced motion.
* **View details** opens the selected meter. With multiple observations, select a point or move the slider to inspect the value and time. A dashed line shows projected stock when available. Calendar month views omit that projection.
* **History** lists individual entries. Sort and filter columns to check a reading, delivery or stocktake.

For **water**, link each garden meter to the main meter in settings. The plan shows up to three branches individually. Open the garden group for four or more. Record the main meter and all branches at matching times. Household use is the difference between the main meter and all linked branches. If any reading is missing or the total is inconsistent, the split is unavailable. The same restriction applies to household wastewater estimates.

For **pellets** (kg) and **firewood** (rm), record an opening stocktake and enter subsequent deliveries. Leave the stock after delivery blank to add the delivery to the balance. A first delivery with no previous stock assumes an empty store. A stocktake in the same minute already includes the delivery. Capacity is optional. Set it to see a percentage. Two stocktakes can establish consumption by accounting for deliveries between them. Two or more cumulative counter readings take precedence. Projections use the recent consumption rate with a 90 day window and fall back to all available intervals.

Calendar months include complete intervals and can end with a closing reading on the first day of the following month up to the opening time. The measurement dates show the actual coverage. A closed month never extends its timeline with today's projected balance.

Open **Settings** with the gear in the top navigation. Closing it returns you to the current reading,
history or house view. On a phone, the gear opens the section list first. Within Settings, press
`⌘ K` or `Ctrl K` to search by task, such as CSV import or contract recognition. Enter opens the first match.

* **Appearance** previews the date, meter reading and cost before saving. Choose compact or normal spacing for this browser.
* **Properties** manages names and time zones. **Meters** groups garden meters under the corresponding main meter.
* **Documents** opens the selected meter's library. **Storage targets** lets named administrators set up and test external destinations independently of backup jobs.
* **Backups** handles local exports, recovery and CSV transfers. Administrators can manage remote jobs in **Backup jobs**.
* Select your initials to see the account, sign in method and sign out action.

The JSON
backup excludes accounts, sessions and display preferences. When a physical meter is replaced,
create a separate meter and record its starting value. Keep the old meter for its history.

Use ungrouped amounts when editing readings or deliveries. If an entry such as `2.500` has two interpretations, choose the intended value before saving. Water readings keep their cubic metre decimal convention. A first property time zone assignment checks existing timestamps and meter order. Resolve reported conflicts before retrying. Renaming a property can leave its time zone unset.

Refill prices keep the currency entered with the transaction. Existing refill prices use EUR.
**Settings → Appearance** determines the default currency for a new refill.

Oil levels distinguish recorded gauge values, refill anchors, estimates based on counter readings
and projections based on the observed daily rate. The app shows the last observed tank level
alongside its estimate, when available. LPG tank levels come from refills and gauge entries in
litres or kilograms. Consumption in cubic metres stays a separate gas meter measurement.

### Electricity and heat balances

In **Settings → Meters**, add one meter per cumulative kWh register. Enter the total on the display, even if the device also reports current power in kW. A property with any of the five new register types opens on the combined energy view.

| Meter type | API `kind` | What to record |
| --- | --- | --- |
| Power | `power` | Electricity imported from the grid |
| Photovoltaics | `pv` | Total electricity generated at the inverter |
| Grid export | `feedin` | Electricity returned to the grid |
| Heat pump (electricity) | `heatpump` | Electricity used by the pump |
| Heat pump (heat) | `heat_output` | Heat delivered by the pump |
| Solar thermal | `solarthermal` | Heat from roof collectors for hot water or heating |

Each balance sums meters of the same kind. Check that existing Power meters cover separate grid imports. Including a main meter and its submeter as two imports counts some electricity twice.

Read the registers together at least twice. The entry form saves all filled fields with the same time and note. Leave an unread register blank. A balance uses only times shared by all registers in the selected view. Additional readings remain available in each meter's history.

* **Electricity** estimates local use of solar power as generation minus exports. Missing exports stay unknown. If exports exceed generation in any interval, the split is unavailable. The calculation assumes that exports come from the PV system and ignores changes in battery storage.
* **Self sufficiency** is the share of total electricity use covered by local solar power. Total use includes grid imports and locally used generation. Pump electricity is already part of that total.
* **Heat** combines measured pump output and solar heat. The pump performance factor divides pump output alone by its electricity use over the same period.

### Prices, tariffs and contract documents

- **Heating oil:** Choose a delivery volume in the oil overview. The estimate uses the
  German average consumer price including taxes from the European Commission's
  [Weekly Oil Bulletin](https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en).
  If the feed has no quote, the app can estimate from the last paid delivery for that meter. It shows the original currency, date and source. An old purchase price is only a guide. Local offers vary by location and quantity.
- **Natural gas:** In **Settings → Tariffs & contracts**, select a meter without an LPG
  tank and enter the gross tariff price per kWh, annual base charge, effective date,
  calorific value, and condition number from the gas bill. The app converts measured
  cubic metres to kWh and adds the base charge in proportion to the measured period.
  It keeps one tariff per meter. Its rates apply from the effective date.
- **Gas reference:** The overview includes the German household average for
  20 to 199 GJ of annual consumption, including taxes, from
  [Eurostat](https://ec.europa.eu/eurostat/databrowser/view/NRG_PC_202/default/table?lang=en).
  This is a semiannual reference for natural gas. The estimate based on it
  uses the published unit price without adding another base charge.

- **Power, drinking water and wood fuels:** Choose the primary meter under
  **Settings → Tariffs & contracts**. Enter the gross price per unit, annual base
  charge and effective date. Water also accepts separate wastewater rates and base
  charges. The volume charge for drinking water uses the full measured supply.
  Wastewater uses household use when all linked garden readings match the measured
  intervals. Otherwise the app labels the result as partial and excludes the
  unknown volume charge.
- **Net electricity cost** equals the import cost less export revenue. Each import and export tariff must cover the selected intervals. Set the pump electricity rate separately to estimate its share. Reference prices for generation and heat estimate their value independently of the electricity bill. Prorated standing charges increase costs and reduce revenue or reference values.
- **Existing tariff attachment** remains available in **Tariffs & contracts**. You can still download, replace or remove the single attachment and use its original recognition flow.

#### Invoices, contracts and delivery receipts

1. Open **Documents** from the navigation or Settings. Choose a main meter and upload a PDF up to 2 MiB. Choose the type and, optionally, one external destination. The original stays in PostgreSQL. You can add a verified external copy later. Search the library by file name, supplier or type.
2. Select the action you want to take. Save just the details, update the current tariff, or book a delivery for a tank or wood store. A contract cannot create a delivery. A delivery receipt cannot change the tariff.
3. Choose local recognition or enter values manually. The offline worker reads text and uses Tesseract for scanned pages. It checks up to eight pages and recognizes primarily German labels. Compare suggestions with their excerpts and select the values to copy into the draft. Enter missing or ambiguous values manually.
4. Check the supplier, date, quantity, currency, total and unit. The calculated price per unit can include standing charges. Only a reviewed tariff changes estimates. For deliveries enter the actual time in the property's time zone and the stock level after delivery if known. Leaving it blank assumes a full tank when capacity is known for oil or LPG, and adds to stock for wood.
5. Confirm the complete draft. The review and ledger update commit together. The same document can be confirmed once. If a separate delivery slip and invoice cover the same amount at the same time, save the second as details only.

A manager can upload multiple documents per main meter. Identical PDF bytes are rejected on the same meter. New uploads share a budget of half of `BACKUP_LIMIT_MB` across the library and legacy attachments. Legacy attachments also retain their 8 MiB combined limit. See [Document storage and recovery](BACKUPS.md#document-storage-and-recovery) for provider setup, access and recovery.

#### Local recognition service

Enable the isolated OCR service with the additional Compose file. For a build from source:

```bash
docker compose -f docker-compose.yml -f docker-compose.ocr.yml build db app
docker compose -f docker-compose.yml -f docker-compose.ocr.yml up -d --no-build --wait
```

With a published image that includes OCR, pull that image first and use the same
two Compose files when starting the services. The worker shares a private spool
with the app and runs without networking or access to PostgreSQL or deployment secrets.
To run a worker outside Docker, install Poppler and Tesseract with German and
English language data, set an absolute private `OCR_SPOOL_DIR` in both processes,
and run `uv run --frozen python -m backend.ocr_worker` alongside the app. Isolate that worker from
unrelated files, services and networks.

Market prices are in EUR. The overview shows the source and observation date or
reporting period. The server refreshes public prices as needed and marks cached
values when a refresh fails. Visible price panels recheck every 15 minutes and on return when due. Manual refresh respects the server cache. Estimates use the single current tariff and do not reconstruct historical contracts. Saved delivery receipts keep the amounts entered
with the transaction. JSON backups use format 6 and include original PDFs and confirmed reviews. The app
can still restore backups in formats 1 through 5.

Click a column heading to sort, or open **Filter columns** to combine filters by
column. Filters apply to all rows before pagination. On narrow screens the history
cards provide a separate sort control. Filtering a backup preview changes the
display only. Restore uses the complete backup.

For the active property, open **Settings → Meters → Choose CSV** to export readings or preview a merge. With read access only, select **Export CSV**. Administrators can also open **Settings → Backups → Reading CSV**. Use the export as a template. The columns are `meter_id,read_at,meter,note`. UTC times
end in `Z`. The app shows new, unchanged and conflicting rows before any write. Resolve conflicts
before merging. Import supports up to 500 readings and 250 KiB per file. Split larger exports and retain the
header in each file. Use a ledger export or application archive for recovery.

## 🚀 Quick start

### Docker Compose

This branch uses PostgreSQL 19 and Python 3.15. Keep the `postgres/` folder with the Compose files. **For an existing PostgreSQL 18 installation, follow the [major upgrade procedure](BACKUPS.md#upgrade-postgresql-18-to-19) before starting version 19.** For a new installation, create the database password once on the Docker host. Keep it after upgrades. The parent directory must remain private because the API and PostgreSQL use different container users.

```sh
set -eu
mkdir -p secrets
chmod 700 secrets
if [ ! -e secrets/postgres_password ]; then
  (umask 077 && openssl rand -hex 32 > secrets/postgres_password)
  chmod 0444 secrets/postgres_password
fi
docker compose up -d --build --wait
```

Open [Usage Counter](http://127.0.0.1:8080). Use `APP_PORT` to select another loopback port. PostgreSQL runs on a private container network with a restricted database role and a separate `pgdata` volume. The `data` volume holds the storage vault key, local recovery copies and any legacy import file. Preserve both volumes and the password file. Compose keeps one web process with its own scheduler. Existing Compose installations require no additional services.

### Kubernetes

The [Helm chart](charts/usage-counter/README.md) runs multiple API replicas with a shared vault and PostgreSQL coordination. Choose an existing PostgreSQL service or let CloudNativePG manage three instances. The chart supports Google Workspace SAML, OIDC, a TLS Gateway, offline OCR, autoscaling, internal Prometheus metrics, a Grafana dashboard and [encrypted B2 recovery](BACKUPS.md#kubernetes-recovery).

Prepare the namespace, credentials and storage classes as described in the [installation guide](charts/usage-counter/README.md). Adapt the [production example](charts/usage-counter/values-production.yaml) before installing. The default installation binds the unauthenticated API to loopback inside each Pod.

```sh
helm upgrade --install usage-counter oci://ghcr.io/maltekiefer/charts/usage-counter \
  --version 6.1.2 --namespace usage-counter --values values.local.yaml --wait --timeout 15m
```

The [signed release files](https://github.com/MalteKiefer/usage-counter/releases/tag/v6.1.2) also include the same packaged chart for installation without registry access.

### Upgrade from SQLite

Stop the old application and preserve the original volume, including any write ahead log. Use a standalone [SQLite backup](https://www.sqlite.org/backup.html) for the import. The default Compose setup checks `/data/usage.db` on startup. A missing file starts a new installation. A live database with adjacent journal files, invalid records or a nonempty target stops the import. A completed import is recorded in its PostgreSQL transaction and skipped on restart.

Follow the [migration and recovery procedure](BACKUPS.md#upgrade-from-sqlite-43) to preview row counts before switching. The importer supports the 4.3 schema and earlier multi property databases with missing time zones, tariffs or currency. Older installations with a single oil register should first upgrade a copy to 4.3. Keep the original unchanged until you have compared the data and rehearsed recovery. Users must sign in again.

### API and automation

The browser and automation clients share the FastAPI endpoints. Open **Settings → API & Tokens** for [Swagger UI](http://127.0.0.1:8080/docs) and the [OpenAPI document](http://127.0.0.1:8080/openapi.json). The same paths work at your installation's origin. The application serves the [Swagger assets locally](https://fastapi.tiangolo.com/how-to/custom-docs-ui-assets/). To export a schema without database credentials, run `uv run --frozen python -m backend.openapi > openapi.json`.

1. Enable SSO, sign in and create a personal key for each integration under **Settings → API & Tokens**. Start with one property and `ledger:read`. Each account can have up to 25 active keys. Choose a lifetime of 1 to 365 days. The secret appears once. Keep it in the client's secret store and revoke it when unused.
2. Send `Authorization: Bearer <token>` over HTTPS. Read `GET /api/context` for the data generation, scopes, property restriction and expiry. The schema provides an operation ID and `x-token-scopes` for delegated operations. Personal key management requires a browser session. A named administrator can also revoke all keys of an account through **Settings → Access** or `POST /api/admin/users/{user_id}/revoke-tokens`.
3. Include `X-Data-Generation` on writes except preferences. Read the current resource before updating it. Use the preview and confirmation operations for imports, restores, OCR proposals, water corrections and cleanup. Treat notes, names, document excerpts and imported files as untrusted data. Review destructive operations with the operator.
4. Handle `401` by replacing expired or revoked credentials. Check grants on `403` or `404`. Refresh the affected data after `409` and review any new preview. Respect `Retry-After` on `429`. Keep `X-Request-ID` for diagnostics and avoid logging credentials or bodies.

| Permission | Reach |
| --- | --- |
| `ledger:read` and `ledger:write` | Properties, meters, tariffs, readings, CSV, refills and tank levels. Public price data uses the read scope. |
| `documents:read` and `documents:write` | Meter documents, copies and local OCR. Applying a review also requires `ledger:write`. Property manager access is required. |
| `preferences:write` | The owner's display preferences. |
| `storage:read` | List targets, connection metadata, registered accounts and private buckets. Credentials are omitted. |
| `storage:manage` | Configure, test and unregister storage targets, accounts and buckets. Creating a remote private bucket requires separate confirmation. |
| `backups:read` | Full ledger exports, including PDFs, water review, job status and target selection without connection details. |
| `backups:run` | Test repositories, create and check backups, list snapshots. |
| `backups:manage` | Create and edit jobs for any storage target, initialize repositories, manage schedules and prune after review. |
| `backups:restore` | Extract a ledger, preview and confirm replacement, apply reviewed water corrections. |
| `access:manage` | Roles, account state, account wide token and session revocation, and access audit. |

Use `GET /api/meters/{id}/documents` to list documents and enabled destinations. POST multipart fields `file`, `kind` and optional `storageId` to the same route. Under `/api/documents/{id}`, POST `/ocr` to queue a proposal and GET `/ocr` to poll. POST the operator reviewed data with `confirmed: true` to `/apply`. Include `ocrRevision` when using a proposal. POST `/store` with a storage ID to copy a local file. GET `/file` for the original or `/file?source=remote` to verify the external copy. Use the same `storageId` for documents and scheduled backups.

Only ledger and document permissions are available for a single property. Bound keys cannot create or delete properties. Delegating storage, backup and access permissions requires a named administrator in `AUTH_ADMIN_EMAILS`. Review and confirm imports, restores and pruning with the same session or API key. Tokens never grant more access than the owner currently holds. The API returns stable error codes in `error` and optional details in `params`.

This example reads the accessible properties using an injected secret. Use your actual origin.

```python
import os
import httpx2

with httpx2.Client(
    base_url="https://usage.example.com",
    headers={"Authorization": "Bearer " + os.environ["USAGE_TOKEN"]},
    timeout=15,
    trust_env=False,
) as api:
    context = api.get("/api/context").raise_for_status().json()
    api.headers["X-Data-Generation"] = context["generation"]
    properties = api.get("/api/objects").raise_for_status().json()
    print(len(properties))
```

### Back up and restore

**Settings → Backups** exports an encrypted `.ucbackup` file by default. Use HTTPS or localhost and choose a unique password of at least 12 characters. Store it separately. The browser handles encryption and decryption. Plain JSON is an explicit option and contains private data including contract PDFs. Both file types use the same validated restore preview.

In **Settings → Storage targets**, connect and test Backblaze B2, S3, Dropbox, WebDAV or SFTP. A single target can hold encrypted document copies and multiple encrypted backup repositories in separate folders. In **Backup jobs**, select the saved target, choose a dedicated folder and keep the repository password separately. A job stays manual until you set an interval. See [backup setup and recovery](BACKUPS.md).

### Storage API

Swagger groups destinations, provider setup and encrypted jobs under **Storage**. Start with `GET /api/context` and send `X-Data-Generation` on writes. A named administrator can use an interactive session or explicitly scoped tokens.

| Operation | Endpoint |
| --- | --- |
| List or add targets | `GET` or `POST /api/admin/storage` |
| Edit or unregister an unused target | `PUT` or `DELETE /api/admin/storage/{id}` |
| Check a target | `POST /api/admin/storage/{id}/test` |
| Configure a Backblaze connection | `/api/admin/storage/accounts` and `/api/admin/storage/buckets` |
| List jobs and target choices, or add a job | `GET` or `POST /api/admin/storage/jobs` |
| Edit or unregister a job | `PUT` or `DELETE /api/admin/storage/jobs/{job_id}` |
| Run a job operation | `POST /api/admin/storage/jobs/{job_id}/{action}` |

For a new job, submit `id`, `storageId`, `prefix` and `password`. Use a target ID from the jobs response. A bucket ID only identifies a provider setting inside a Backblaze target. Actions are `init`, `test`, `check`, `backup`, `list`, `restore`, `prune-preview` and `prune`. Restore extracts a preview for separate review.

**Upgrading clients from 5.4.0** requires switching from `/api/admin/b2` to the routes above and using the new token permissions for connection management. Existing jobs migrate on startup. See [upgrading storage](BACKUPS.md#upgrading-storage).

The optional [external backup service](BACKUPS.md#external-storage-recovery) saves linked document copies and job repository histories to a separate B2 repository. Install the host tools separately from the container. A PostgreSQL dump preserves the links and settings needed to use those copies.

Review the full counts and grants before replacing the ledger. Format 6 requires both PDF lists even when empty. Format 5 only includes legacy contract attachments. Older files may omit both lists. A replacement restores exactly the incoming library. If the file, current data or grants change, or the preview expires after 15 minutes, preview again. A successful replacement saves one
downloadable snapshot of the preceding ledger. The snapshot is replaced on
the next restore. Keep separate recovery copies off the server.

Restoring a ledger clears its property grants. Review the restored properties before granting access again. Keep a separate PostgreSQL dump and a protected copy of the storage vault key for full installation recovery. A replacement stops if the current data cannot be saved as a valid recovery ledger within the configured JSON limit.

Both a ledger replacement and an applied water migration rotate the data generation and revoke every API key restricted to a property. Check permissions before issuing replacements. Clients with keys that have no property restriction must refresh their generation through `GET /api/context`.

Programmatic writers must send the `X-Data-Generation` header obtained from a
ledger read such as `GET /api/objects`. After a `409 data.stale` response, reload
the current records before constructing a new write. This prevents a stale
client from writing against IDs reused by a restore. For restore, first send the JSON to `POST /api/restore/preview`, then send identical bytes to `POST /api/restore?confirm=replace` with the returned `previewId` in `X-Restore-Preview`. A `409 backup.previewChanged` requires another review. Refill clients should send a fresh UUID v4 as `operationId` and reuse it only for retries of that delivery.

### Review water readings after an upgrade

Enter the full water register in cubic metres. Both `123,456` and `123.456` mean
123.456 m³, independent of the number format in Settings. Leave out thousands
separators. The form shows the stored value before submitting and asks for
confirmation when the digits look like litres copied as cubic metres. Intervals
under one hour retain their measured volume and duration without a daily rate.

After upgrading, the app checks historical water readings for common unit errors and
unusual intervals. When it finds a possible problem, administrators see a link to
**Settings → Water review**. Compare each proposal with the original meter
record or photo, select the corrections to apply, and confirm. The app checks the
current readings again and saves a verified application archive before writing. The app
shows its filename after completion. The snapshot is stored in `DATA_DIR/water-migrations`. Entries without a reliable proposal remain
available for individual review in **History**.

To review another database or use the command line, run a read-only review:

```bash
npm run migrate:water
```

With Docker Compose, run `docker compose exec -T app python -m backend.water`.
Use `--meter ID` to review only one water meter. The output shows suspicious
readings and their neighbors. It may propose dividing a reading by 1,000
when comparable readings support that interpretation. Short intervals or
unusually large changes alone do not identify a correct meter value.

Verify each proposed correction against the original meter record or photo and
save the approved entries from `suggestedPlan` as a JSON array in `plan.json`.
Each entry includes `id`, `meterId`, `readAt`, `expected` and `corrected`. To
apply the approved plan, first stop application writes and then run:

```bash
npm run migrate:water -- --apply plan.json --backup /path/to/pre-water-fix.ucarchive
```

Place the backup outside the application's build context. The command checks
the original value and timestamp, creates a verified application archive at a new
path, and commits the corrections together. Start the server and reload any
open pages afterward. The app can also correct an individual reading from
**History**.

### Pin the published image

After publication, to deploy an immutable reference,
use the attested image digest from the release workflow and set
`USAGE_COUNTER_IMAGE=ghcr.io/maltekiefer/usage-counter@sha256:<digest>` in
`.env`. Verify its provenance against this repository before deploying. Leave
that override unset when building the application from the main branch with
`docker compose up -d --build`. [GitHub artifact attestation verification](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/verifying-artifact-attestations)

### From source

Install uv and Node.js 26 or later. Use PostgreSQL 16 or newer and a dedicated role with permission to create tables and functions in the application schema. Supply `DATABASE_URL` or a protected `DATABASE_URL_FILE`. The following example assumes a local PostgreSQL role and socket authentication.

```sh
createdb usage
export DATABASE_URL=postgresql:///usage
uv sync --locked --python 3.15
npm ci --ignore-scripts
npm run dev
```

Vite on port 5173 proxies the API, authentication and documentation to port 3001. To serve the built frontend through FastAPI, run `npm run build` and `npm start`.

## ⚙️ Configuration

All settings are read from environment variables. Copy [`.env.example`](.env.example) to `.env` to set them for Docker Compose.
Invalid values stop the server at start-up with a message that names the variable.

| Variable | Default | Meaning |
|---|---|---|
| `WEB_HA_ENABLED` | `false` | Share review signatures and request budgets across replicas. Requires the same provisioned `STORAGE_MASTER_KEY_FILE` on all Pods |
| `SCHEDULER_ENABLED` | `true` outside HA | Run periodic tasks in this web process. HA requires the separate `python -m backend.scheduler` command |
| `METRICS_PORT` | unset | Enable the dedicated internal Prometheus listener. Keep this port private |
| `PORT` | `3001` | Port of the API server |
| `HOST` | `127.0.0.1` | Interface to bind. The container sets `0.0.0.0` |
| `DATABASE_URL` or `DATABASE_URL_FILE` | unset | PostgreSQL connection string or its file for direct starts |
| `POSTGRES_PASSWORD_FILE` | `./secrets/postgres_password` in Compose | Path to the Compose password secret |
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER` | `db`, `5432`, `usage`, `usage` | Used with the password file when no database URL is supplied |
| `PGDATA_VOLUME` | Compose project default | Persistent database volume. Override only during a planned migration. |
| `DATA_DIR` | `./data` | Private files, mounted at `/data` in Compose |
| `LEGACY_SQLITE_PATH` | unset | Optional import source. Compose uses `/data/usage.db`. |
| `APP_PORT` | `8080` | Loopback port published by Compose |
| `ALLOWED_HOSTS` | *(empty)* | Extra host names accepted in the Host header, comma separated |
| `TRUSTED_PROXY_CIDRS` | *(empty)* | Proxy addresses or exact CIDRs that overwrite forwarded headers |
| `AUTH_ACCESS_MODE` | `shared` | Use `scoped` with sign-in and explicit object permissions |
| `AUTH_ADMIN_EMAILS` | *(empty)* | Allowlisted accounts authorized to administer access and global actions |
| `ACCESS_AUDIT_RETENTION_DAYS` | `0` | Keep access history indefinitely, or set 1 to 36500 days |
| `B2_JOBS_FILE` | unset | Optional import of legacy jobs through [the B2 overlay](docker-compose.b2.yml). |
| `BACKUP_LIMIT_MB` | `25` | Largest JSON export or restore in MiB, 1 to 100 |
| `OCR_SPOOL_DIR` | unset | Absolute private spool directory shared with the local OCR worker |
| `STORAGE_MASTER_KEY_FILE` | `DATA_DIR/usage.b2.key` | Absolute path to the shared private 32 byte vault key. The previous `B2_MASTER_KEY_FILE` setting remains supported. |
| `OIDC_ENABLED` | `false` | `true` turns on sign-in with Pocket-ID or Google Workspace, see below |
| `SAML_ENABLED` | `false` | `true` turns on SAML sign-in with Google Workspace, see below |
| `SESSION_DAYS` | `7` | How long a sign-in stays valid, 1 to 30 days |
| `USAGE_COUNTER_VERSION` | `6.1.2` | Image tag used by Docker Compose |

### Secrets from files

Set `OIDC_CLIENT_SECRET_FILE` to read the OIDC client secret from a file. Docker secrets
mount these files under `/run/secrets/`.

### Single sign-on

Enable one sign-in method per installation. The app shows a login screen and protects data
endpoints with a session or an explicitly scoped personal token. `GET /api/session` remains available to report the sign-in state.
Authorized users share the data and keep their own language, number, date and currency choices.

### OpenID Connect

The app uses PKCE, state and nonce for OpenID Connect sign-in.

| Variable | Meaning |
|---|---|
| `OIDC_ENABLED` | `true` turns on sign-in. The server stops at start-up if a required value is missing |
| `OIDC_PROVIDER` | `pocket-id` (default) or `google-workspace` |
| `OIDC_GOOGLE_WORKSPACE_DOMAIN` | Required with Google Workspace. The organization domain, such as `example.com` |
| `OIDC_ISSUER_URL` | Required for Pocket-ID, using `https` (or `http` on localhost). Google Workspace uses `https://accounts.google.com` |
| `OIDC_CLIENT_ID` | Client ID issued by the selected provider |
| `OIDC_CLIENT_SECRET` or `OIDC_CLIENT_SECRET_FILE` | Client secret, preferably as a file |
| `OIDC_REDIRECT_URL` | Callback URL `https://<your-host>/auth/callback`, must be `https` (or `http` on localhost) |
| `OIDC_ALLOWED_EMAILS` | Comma separated list of the only mail addresses that may sign in. Required |
| `OIDC_SCOPES` | Default `openid profile email`. The app requires `openid` and `email` |

#### Pocket-ID setup

1. Create an OIDC client with the callback URL `OIDC_REDIRECT_URL`.
2. Copy the client ID and secret. Store the secret in `secrets/oidc_client_secret` (ignored by git).
3. In `docker-compose.yml`, uncomment `OIDC_CLIENT_SECRET_FILE`, the service `secrets` block and the top level `secrets` block.
4. Set `OIDC_ENABLED=true`, the issuer, client ID, redirect URL and allowed mail addresses in `.env`, then run `docker compose up -d`.

#### Google Workspace OpenID Connect setup

1. In a Google Cloud project owned by the Workspace organization, configure the [Google Auth Platform application](https://support.google.com/cloud/answer/10311615) with an **Internal** audience.
2. Create an OAuth client of type **Web application** and register the exact redirect URI, such as `https://usage.example.com/auth/callback`. Use the same URI for `OIDC_REDIRECT_URL`.
3. Configure the environment and make the OAuth client secret available separately. For Compose, store it in `secrets/oidc_client_secret` and enable the secret mounts described above.

```dotenv
OIDC_ENABLED=true
OIDC_PROVIDER=google-workspace
OIDC_GOOGLE_WORKSPACE_DOMAIN=example.com
OIDC_CLIENT_ID=your-client-id.apps.googleusercontent.com
OIDC_REDIRECT_URL=https://usage.example.com/auth/callback
OIDC_ALLOWED_EMAILS=alice@example.com,bob@example.com
ALLOWED_HOSTS=usage.example.com
```

The app uses Google's fixed issuer for this provider. It validates the ID token signature, compares
the signed `hd` claim with the configured Workspace domain, and requires a verified email on the
allowlist. See the [Google OpenID Connect guide](https://developers.google.com/identity/openid-connect/openid-connect).

### Google Workspace SAML setup

1. In Google Admin, go to **Apps → Web and mobile apps → Add app → Add custom SAML app**.
   Download the Google identity provider metadata XML. See the [Google Admin guide](https://support.google.com/a/answer/6087519).
2. Enter the values below, using the public HTTPS host of your installation.

| Google Admin field | Value |
|---|---|
| ACS URL | `https://usage.example.com/auth/saml/callback` |
| Entity ID | `https://usage.example.com/auth/saml/metadata` |
| Signed response | Enabled |
| Name ID format | `EMAIL` (email address) |
| Name ID | **Basic Information → Primary email** |
| Start URL, attribute mappings and group membership | Leave empty |

3. Enable the app for the intended users in **User access**. Google Admin controls who can use the
   SAML app, and Usage Counter allows only the primary email addresses configured below.
4. Save the downloaded XML as `secrets/google-idp-metadata.xml` for Docker Compose. Uncomment
   `SAML_IDP_METADATA_FILE` and the `saml_idp_metadata` entries in both Compose secrets blocks.
   When starting the server directly, set `SAML_IDP_METADATA_FILE` to the path to the downloaded XML.
5. Apply the environment below, restart the app and start sign-in from Usage Counter.

```dotenv
OIDC_ENABLED=false
SAML_ENABLED=true
SAML_ACS_URL=https://usage.example.com/auth/saml/callback
OIDC_ALLOWED_EMAILS=alice@example.com,bob@example.com
ALLOWED_HOSTS=usage.example.com
```

Update the local metadata file and restart the app when Google rotates its signing certificate.
Set `SAML_IDP_ROTATION_METADATA_FILE` to an overlapping metadata file from the same Google
provider during rotation. For Docker Compose, uncomment the rotation metadata file and its secret
mount. The Access page shows how long currently usable signing keys remain valid.
The app validates signed responses using the downloaded certificates, checks the issuer, audience
and recipient, and accepts only responses to a sign-in initiated by the same browser.

Session cookies are `HttpOnly` and `SameSite=Lax`. They are `Secure` for HTTPS sign-in. Only a
hash of the session token is stored. Behind a reverse proxy, add the public host name to `ALLOWED_HOSTS`.

### Access and login diagnostics

For installations where users need different properties, set `AUTH_ACCESS_MODE=scoped` and add
one or more allowlisted addresses to `AUTH_ADMIN_EMAILS`. Have a person sign in once, then use
**Settings → Access** to grant viewer, recorder or manager permission for each property. Accounts
without grants see an empty property list. The Access page can revoke sessions or disable accounts.

When Google Workspace login fails, the page displays a reference. Search for that reference in
`docker compose logs app` or the server logs. The structured event identifies the provider,
processing phase and reason. Early SAML errors also return `X-Login-Reference`. Proxy access logs should omit authentication query strings.

At startup check `access.policy` against the intended provider, administrator count, access mode, hosts and trusted proxies. The access history pages show old and new roles and a ledger identifier for new events. The app rechecks sessions and property access when users return to a tab. Monitor signing certificate, recovery, OCR and price events as described in [the security policy](SECURITY.md).

When serving HTTPS through a reverse proxy, set `TRUSTED_PROXY_CIDRS` to only the immediate proxy
addresses or a dedicated trusted network. Configure the proxy to overwrite forwarded headers.

## 🔒 Security

> [!WARNING]
> When single sign-on is disabled, the API has **no authentication**. Enable single sign-on before exposing the app publicly.

- Requests are rejected unless the Host header matches `localhost`, `127.0.0.1`, `::1` or `ALLOWED_HOSTS`. This blocks DNS rebinding.
- Security headers: Content-Security-Policy, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`.
- The container runs as user `1000` with a read-only root filesystem, all capabilities dropped and `no-new-privileges`.
- Release images carry build provenance and an SBOM.
- Routine npm, uv, GitHub Actions and container updates use a seven-day Dependabot cooldown. CodeQL and dependency review run on pull requests.
- Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## 🧪 Development

| Command | What it does |
|---|---|
| `npm run dev` | API and web app with frontend hot reload. Restart the API after backend changes. |
| `npm run lint` | ESLint over client and scripts |
| `npm test` | Unit and PostgreSQL API tests using `TEST_DATABASE_URL` |
| `npm run build` | Production build of the web app |

See [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request workflow.

## 🧱 Tech stack

React 19 · Vite · Recharts · Python 3.15 · FastAPI · PostgreSQL · Docker · GitHub Actions

## 📜 License

[MIT](LICENSE) © Malte Kiefer
