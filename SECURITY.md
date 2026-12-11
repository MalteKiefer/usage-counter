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

- When OIDC is enabled, API data is shared across authorized accounts. The email allowlist
  applies to both providers. Google Workspace also requires the configured hosted domain in
  the signed ID token. With OIDC disabled, keep the default loopback binding or use an
  authenticating reverse proxy.
- The Host header is checked against `localhost`, `127.0.0.1`, `::1` and the names listed in
  `ALLOWED_HOSTS`. This protects against DNS rebinding, not against users who can reach the port directly.
- Data is stored unencrypted in a SQLite file. Protect the file and its volume accordingly.
