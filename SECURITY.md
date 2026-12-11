# Security policy

## Supported versions

Only the latest release receives security fixes.

| Version | Supported |
| ------- | --------- |
| 3.0.2   | yes       |

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/MalteKiefer/usage-counter/security/advisories/new).
Do not open a public issue for security problems.

Include the affected version or commit, the steps to reproduce, and the impact as you see it.
Reports are reviewed on a best-effort basis. You will receive an answer on the advisory.

## Known limitations

- When OIDC is enabled, data endpoints require an authorized session. Authorized accounts
  share all data, including backup export and restore. Both providers require a verified email
  on the allowlist, and the app rechecks that list for active sessions. Google Workspace also
  requires the configured hosted domain in the signed ID token at sign-in.
- With OIDC disabled, keep the default loopback binding or use an authenticating reverse proxy.
- The Host header is checked against `localhost`, `127.0.0.1`, `::1` and the names listed in
  `ALLOWED_HOSTS`. This protects against DNS rebinding, not against users who can reach the port directly.
- Production frontend requests are rate limited by client IP. Requests forwarded by the same
  reverse proxy share a budget.
- Data is stored unencrypted in a SQLite file. Protect the file and its volume accordingly.
