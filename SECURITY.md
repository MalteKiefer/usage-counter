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

- With single sign-on enabled, data endpoints require an authorized session. Authorized accounts
  share all data, including backup export and restore. The app checks the email allowlist at
  sign-in and for active sessions.
- OpenID Connect requires a verified email. Google Workspace OpenID Connect also requires the
  configured hosted domain in the signed ID token.
- Google Workspace SAML requires a signed response from the configured identity provider, an
  email Name ID, a matching audience and recipient, and a single-use request bound to the browser.
  Keep the downloaded signing metadata current.
- With single sign-on disabled, keep the default loopback binding or use an authenticating reverse proxy.
- The Host header is checked against `localhost`, `127.0.0.1`, `::1` and the names listed in
  `ALLOWED_HOSTS`. This protects against DNS rebinding, not against users who can reach the port directly.
- Production frontend requests are rate limited by client IP. Requests forwarded by the same
  reverse proxy share a budget.
- Data is stored unencrypted in a SQLite file. Protect the file and its volume accordingly.
