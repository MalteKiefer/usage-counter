# Contributing

Thanks for your interest. Bug reports and pull requests are welcome.

## Development setup

Use Node.js 26 or later, uv, Python 3.15 and PostgreSQL 16 or later. Give the local application role permission to create tables and functions. Use a separate test database whose role can create temporary schemas. The example uses local socket authentication.

```bash
createdb usage_dev
createdb usage_test
export DATABASE_URL=postgresql:///usage_dev
export TEST_DATABASE_URL=postgresql:///usage_test
uv sync --locked --python 3.15
npm ci --ignore-scripts
npm run dev
```

The API runs on port 3001 and the Vite dev server on port 5173 (or the next free port).

## Checks

Install native `restic` on `PATH` to run the encrypted repository tests. Without it, those tests are skipped. Run these checks before opening a pull request. CI also checks workflow syntax, builds and scans the container, and runs CodeQL and dependency review.

```bash
uv run --frozen ruff check backend scripts tests
uv run --frozen ruff format --check backend scripts tests
uv run --frozen python -m backend.openapi > /dev/null
npm run lint
npm test
npm run build
npm audit --omit=dev --audit-level=high
```

Keep the seven day release window for direct and transitive dependencies, including major versions. Use `npm update` with the project `.npmrc`, and `uv lock --upgrade` with the cutoff in `pyproject.toml`. Review pinned runtime image indexes and workflow commit hashes separately. Do not copy a personal npm configuration into Docker builds.

Behaviour changes need tests. Server changes are covered in `tests/test_*.py`,
calculation changes in `src/lib/*.test.js`. For navigation or form changes, also verify the
affected flow in a browser. Use sample data and mock identity providers for local authentication
tests. Check every new delegated operation in Swagger and add tests for its scope, owner permissions, property boundary and input errors. Keep the token scope policy in `backend/tokens.py` aligned with the documented operations. Database tests create a unique schema per case and drop only that schema on exit.

For meter navigation, open `/tests/meter-switch.html` on the local Vite server. The test uses sample readings and should display `Passed` after switching from heating oil to electricity and returning to the dashboard.

For [energy balances](README.md#electricity-and-heat-balances), test shared and mismatched observation times, zero and missing exports, multiple meters of one kind and incomplete tariff coverage. Check that pump electricity is counted once. Exercise batch entry, keyboard navigation, interval playback and reduced motion in the browser.

For image or storage changes, run `docker build -t usage-counter:ci .` and
`bash scripts/check-image.sh usage-counter:ci`. The script starts a disposable
Compose project on a free loopback port and checks OCR and encrypted recovery. It also builds the database from `postgres/Dockerfile`, tests startup as the postgres user, and verifies that PostgreSQL refuses an old data directory.
Use synthetic databases and isolated repositories. Keep live storage credentials
out of tests. Check that a restore preview expires after intervening writes and
that retention cannot cross job boundaries.

## Kubernetes checks

Keep the chart version, application version and Compose defaults aligned. Run `helm lint --strict charts/usage-counter` and repeat with `-f charts/usage-counter/values-production.yaml`. The two [Kubernetes jobs](.github/workflows/kubernetes.yml) exercise the chart on fresh kind clusters using synthetic data. Use a disposable Docker environment. The scripts do not reuse an existing cluster or remove the test clusters.

```sh
docker build -t usage-counter:ci .
docker build -t usage-counter-db:ci ./postgres
bash scripts/kubernetes-test.sh usage-counter:ci usage-counter-db:ci
bash scripts/kubernetes-ha.sh usage-counter:ci
```

The second test needs enough Docker resources for one control plane and three workers. Check the inotify instance limit if kubelets cannot start. The release workflow checks both jobs before publishing the digest pinned chart.

## Languages, formats and units

- Languages: add `src/i18n/<code>.js` with the same keys as `src/i18n/de.js`, then an entry in `LANGUAGES` in `src/lib/locale.js`. The test in `src/i18n.test.js` fails until the keys match.
- Number formats, date orders and currencies are lists in `src/lib/locale.js`. Number and date output comes from `Intl`, so new entries need no code.
- Units: `src/lib/meters.js` defines meter kinds and flow roles. `src/lib/units.js` selects the display units and precision. Unit text comes from `Intl` where it exists; units missing from `Intl` have a fixed symbol in `src/lib/format.js`.
- Errors: the server answers with a code and parameters (`err.<code>` in the dictionaries). Add a new code to every language file.

## Data changes

Check migration on a disposable pre-upgrade database. Ensure JSON backup preview, restore and recovery
agree with normal write validation. Cover clock transitions and an unchanged transaction amount across
display preferences when changing time or currency code. Test sign-in with local synthetic providers and
keep the diagnostic stream free of authentication payloads.

## Dependencies

Routine Dependabot updates have a seven-day cooldown. Keep dependency versions in sync with
`package-lock.json` and `uv.lock`, and keep the CodeQL initialization and analysis actions on the same release.

## Pull requests

- Use a new branch and keep one logical change per pull request.
- Describe what changed and why, and how you tested it.
- Request review from the code owner. Refresh the branch against its current target and wait
  for the required checks to pass before merging.
- Refresh the code graph with `graphify update .`. Keep generated graph files and local handover
  notes out of commits.
- Do not commit local data or configuration. Keep `data/`, `secrets/`, `.env`, dumps and recovery archives private.

## Commit messages

- Sign each commit with `git commit -S`. Use an imperative subject, at most 72 characters, for example `Add water meter pairing test`.
- The body explains why the change is needed when that is not obvious from the diff.

## Security issues

Do not report security problems in public issues. See [SECURITY.md](SECURITY.md).
