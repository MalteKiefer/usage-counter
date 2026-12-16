import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

const ISSUER = 'https://accounts.google.com';
const AUTHORIZATION_URL = `${ISSUER}/o/oauth2/v2/auth`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const CLIENT_ID = 'usage.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-secret';
const DOMAIN = 'workspace.example';
const EMAIL = 'anna@alias.example';
const MEMBER = 'member@workspace.example';
const REDIRECT = 'https://usage.example/auth/callback';
const dir = mkdtempSync(path.join(os.tmpdir(), 'usage-google-auth-'));
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const codes = new Map();
const nativeFetch = globalThis.fetch;
let server;
let base;
let jwksRequests = 0;

function signIdToken(payload, invalid) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', kid: 'test' })}.${encode(payload)}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), privateKey);
  if (invalid) signature[0] ^= 0xff;
  return `${unsigned}.${signature.toString('base64url')}`;
}

async function googleFetch(url, options) {
  switch (String(url)) {
    case `${ISSUER}/.well-known/openid-configuration`:
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: AUTHORIZATION_URL,
        token_endpoint: TOKEN_URL,
        jwks_uri: JWKS_URL,
        authorization_response_iss_parameter_supported: true,
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
      });
    case TOKEN_URL: {
      const request = new Request(url, options);
      const form = await request.formData();
      const code = form.get('code');
      const grant = codes.get(code);
      codes.delete(code);
      assert.ok(grant);
      assert.equal(request.headers.get('authorization'), null);
      assert.equal(form.get('client_id'), CLIENT_ID);
      assert.equal(form.get('client_secret'), CLIENT_SECRET);
      assert.equal(form.get('redirect_uri'), REDIRECT);
      assert.equal(crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'), grant.challenge);
      const now = Math.floor(Date.now() / 1000);
      const token = signIdToken({
        iss: ISSUER,
        sub: 'google-subject',
        aud: CLIENT_ID,
        iat: now,
        exp: now + 300,
        nonce: grant.nonce,
        email: EMAIL,
        email_verified: true,
        hd: DOMAIN,
        ...grant.claims,
      }, grant.invalidSignature);
      return Response.json({ access_token: 'access', token_type: 'Bearer', id_token: token });
    }
    case JWKS_URL:
      jwksRequests++;
      return Response.json({ keys: [jwk] });
    default:
      throw new Error(`Unexpected outbound URL in Google Workspace test: ${url}`);
  }
}

before(async () => {
  process.env.DB_PATH = path.join(dir, 'auth.db');
  process.env.OCR_SPOOL_DIR = path.join(dir, 'ocr');
  process.env.OIDC_ENABLED = 'true';
  process.env.OIDC_PROVIDER = 'google-workspace';
  process.env.OIDC_GOOGLE_WORKSPACE_DOMAIN = DOMAIN;
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
  process.env.OIDC_REDIRECT_URL = REDIRECT;
  process.env.OIDC_ALLOWED_EMAILS = [EMAIL, MEMBER].join(',');
  process.env.AUTH_ACCESS_MODE = 'scoped';
  process.env.AUTH_ADMIN_EMAILS = EMAIL;
  // No secret files exist. The access test cannot contact a cloud endpoint.
  process.env.B2_JOBS_FILE = path.join(dir, 'jobs.json');
  writeFileSync(process.env.B2_JOBS_FILE, JSON.stringify(['house', 'office'].map((id) => ({
    id, tenant: id, region: 'eu-central-003', bucket: 'example-' + id, prefix: 'data',
    keyIdFile: path.join(dir, id, 'key-id'), applicationKeyFile: path.join(dir, id, 'application-key'),
    passwordFile: path.join(dir, id, 'password'), intervalHours: 0,
  }))));
  mock.method(globalThis, 'fetch', googleFetch);
  const { app } = await import('./app.js');
  const { initAuth } = await import('./auth.js');
  await initAuth();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  mock.restoreAll();
  if (server) await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const call = (url, cookie) => nativeFetch(`${base}${url}`, {
  redirect: 'manual',
  headers: cookie ? { Cookie: cookie } : {},
});

test('the market price route requires sign-in when authentication is enabled', async () => {
  const response = await call('/api/energy-prices');
  assert.equal(response.status, 401);
  assert.match(response.headers.get('cache-control'), /no-store/);
});

async function signIn(claims = {}, invalidSignature = false) {
  const login = await call('/auth/login');
  assert.equal(login.status, 302);
  const authorization = new URL(login.headers.get('location'));
  assert.equal(authorization.origin + authorization.pathname, AUTHORIZATION_URL);
  assert.equal(authorization.searchParams.get('hd'), DOMAIN);
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');

  const code = crypto.randomBytes(16).toString('base64url');
  codes.set(code, {
    challenge: authorization.searchParams.get('code_challenge'),
    nonce: authorization.searchParams.get('nonce'),
    claims,
    invalidSignature,
  });
  const cookie = login.headers.get('set-cookie').match(/__Host-usage_oidc_login=[^;]+/)[0];
  const query = new URLSearchParams({ code, state: authorization.searchParams.get('state'), iss: ISSUER });
  return call(`/auth/callback?${query}`, cookie);
}

test('Google Workspace signs in only with a verified allowlisted address and the configured Workspace claim', async () => {
  const res = await signIn();
  assert.equal(res.headers.get('location'), '/');
  assert.ok(jwksRequests > 0);
  const cookies = res.headers.get('set-cookie');
  assert.match(cookies, /Secure/);
  const cookie = cookies.match(/__Host-usage_oidc_session=[^;]+/)[0];
  const session = await (await call('/api/session', cookie)).json();
  assert.deepEqual(session.auth, { enabled: true, provider: 'google-workspace', accessMode: 'scoped' });
  assert.equal(session.user.email, EMAIL);
  assert.equal(session.user.admin, true);
  assert.equal((await (await call('/api/session', cookie.replace('__Host-usage_oidc_session', 'usage_session'))).json()).user, null);
  assert.equal((await call('/api/objects', cookie)).status, 200);
});

test('Google Workspace rejects absent or mismatched hd, unverified emails, and unlisted users', async () => {
  for (const claims of [
    { hd: undefined },
    { hd: 'other.example' },
    { hd: 'workspace.example.other.example' },
    { email_verified: false },
    { email: 'unlisted@workspace.example' },
  ]) {
    const res = await signIn(claims);
    assert.match(res.headers.get('location'), /^\/\?login=denied&ref=[a-f0-9]{16}$/);
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /__Host-usage_oidc_session/);
  }
});

test('Google Workspace rejects invalid signatures, audiences and nonces', async () => {
  const invalid = [
    await signIn({}, true),
    await signIn({ aud: 'wrong.apps.googleusercontent.com' }),
    await signIn({ nonce: 'wrong-nonce' }),
  ];
  for (const res of invalid) {
    assert.match(res.headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /__Host-usage_oidc_session/);
  }
});

test('Google Workspace refuses legacy and differently scoped session tokens', async () => {
  const { db } = await import('./db.js');
  const { id } = db.prepare('SELECT id FROM users WHERE issuer = ?').get(ISSUER);
  const insert = db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  const hash = (value) => crypto.createHash('sha256').update(value).digest('base64url');
  const sessionHash = (token, clientId, domain) => hash(JSON.stringify(['google-workspace', ISSUER, clientId, domain, token]));
  const expires = Date.now() + 60_000;
  insert.run(hash('legacy-token'), id, expires);
  insert.run(sessionHash('other-domain-token', CLIENT_ID, 'other.example'), id, expires);
  insert.run(sessionHash('other-client-token', 'former-client.apps.googleusercontent.com', DOMAIN), id, expires);
  for (const token of ['legacy-token', 'other-domain-token', 'other-client-token']) {
    assert.equal((await call('/api/objects', `__Host-usage_oidc_session=${token}`)).status, 401);
  }
});

test('scoped access limits reads and writes by property, and administrators can revoke and disable accounts', async () => {
  async function sessionCookie(response) {
    assert.equal(response.headers.get('location'), '/');
    return response.headers.get('set-cookie').match(/__Host-usage_oidc_session=[^;]+/)[0];
  }
  const admin = await sessionCookie(await signIn());
  const expires = (await call('/api/session', admin)).headers.get('X-Session-Expires-At');
  assert.ok(Number(expires) > Date.now());
  const memberLogin = { email: MEMBER, sub: 'google-member' };
  const member = await sessionCookie(await signIn(memberLogin));
  const otherMemberSession = await sessionCookie(await signIn(memberLogin));
  const generation = (await call('/api/objects', admin)).headers.get('x-data-generation');
  const write = (method, url, cookie, body) => nativeFetch(base + url, {
    method,
    headers: {
      Cookie: cookie, Origin: new URL(REDIRECT).origin, 'X-Data-Generation': generation, 'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const first = await (await write('POST', '/api/objects', admin, { name: 'First' })).json();
  const second = await (await write('POST', '/api/objects', admin, { name: 'Second' })).json();
  const firstMeter = await (await write('POST', `/api/objects/${first.id}/meters`, admin, {
    kind: 'water', name: 'Water',
  })).json();
  const secondMeter = await (await write('POST', `/api/objects/${second.id}/meters`, admin, {
    kind: 'water', name: 'Water',
  })).json();
  const firstGas = await (await write('POST', `/api/objects/${first.id}/meters`, admin, {
    kind: 'gas', name: 'Gas',
  })).json();
  const secondGas = await (await write('POST', `/api/objects/${second.id}/meters`, admin, {
    kind: 'gas', name: 'Gas',
  })).json();
  assert.ok(firstMeter.id && secondMeter.id && firstGas.id && secondGas.id);
  const tariff = { pricePerKwh: 0.1, annualBasePrice: 20, calorificValue: 10, conditionNumber: 1, validFrom: '2025-01-01' };
  const gasRoute = `/api/meters/${firstGas.id}/gas-tariff`;
  assert.equal((await write('PUT', gasRoute, member, { tariff })).status, 404);
  const waterTariff = { pricePerUnit: 2, annualBasePrice: 40, validFrom: '2025-01-01', wastewaterPricePerM3: 3 };
  const utilityRoute = `/api/meters/${firstMeter.id}/utility-tariff`;
  assert.equal((await write('PUT', utilityRoute, member, { tariff: waterTariff })).status, 404);
  const contractRoute = `/api/meters/${firstMeter.id}/contract-document`;
  const writeContract = (cookie, url = contractRoute) => nativeFetch(base + url, {
    method: 'PUT',
    headers: {
      Cookie: cookie, Origin: new URL(REDIRECT).origin, 'X-Data-Generation': generation, 'Content-Type': 'application/pdf',
    },
    body: '%PDF-1.7\nSynthetic fixture\n%%EOF\n',
  });
  assert.equal((await call(contractRoute + '/status')).status, 401);
  assert.equal((await call(contractRoute + '/ocr')).status, 401);
  assert.equal((await writeContract(admin)).status, 200);
  const adminInfo = await (await call('/api/admin/access', admin)).json();
  assert.equal((await call('/api/admin/b2')).status, 401);
  const cloud = await (await call('/api/admin/b2', admin)).json();
  assert.deepEqual(cloud.jobs.map((job) => job.id), ['house', 'office']);
  assert.doesNotMatch(JSON.stringify(cloud), /keyIdFile|applicationKeyFile|passwordFile|key-id/);
  assert.equal((await call('/api/admin/b2', member)).status, 403);
  assert.equal((await write('POST', '/api/admin/b2/house/backup', member, {})).status, 403);
  assert.equal((await write('POST', '/api/admin/b2/unknown/backup', admin, {})).status, 422);
  assert.equal((await write('POST', '/api/admin/b2/house/prune', admin, {})).status, 409);
  assert.equal((await write('POST', '/api/admin/b2/house/test', admin, {})).status, 502);
  const failed = await (await call('/api/admin/b2', admin)).json();
  assert.deepEqual(failed.jobs.map((job) => job.lastError), ['B2_SECRET', null]);
  const memberId = adminInfo.users.find((user) => user.email === MEMBER).id;
  assert.equal((await call('/api/admin/access', member)).status, 403);
  assert.equal((await call('/api/backup', member)).status, 403);
  assert.equal((await call('/api/water-migration', member)).status, 403);
  assert.equal((await write('POST', '/api/water-migration', member, { plan: [] })).status, 403);
  assert.equal((await call('/api/water-migration', admin)).status, 200);
  const deniedRestore = await nativeFetch(base + '/api/restore/preview', {
    method: 'POST',
    headers: { Cookie: member, Origin: new URL(REDIRECT).origin, 'Content-Type': 'application/json' },
    body: 'invalid JSON',
  });
  assert.equal(deniedRestore.status, 403);
  assert.deepEqual(await (await call('/api/objects', member)).json(), []);
  assert.equal((await call(`/api/objects/${first.id}/meters`, member)).status, 404);

  const grant = `/api/admin/access/${first.id}/${memberId}`;
  assert.equal((await nativeFetch(base + grant, {
    method: 'PUT',
    headers: {
      Cookie: admin, Origin: new URL(REDIRECT).origin, 'X-Data-Generation': 'superseded',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ role: 'viewer' }),
  })).status, 409);
  assert.equal((await write('PUT', grant, admin, { role: 'viewer' })).status, 204);
  assert.equal((await call(contractRoute + '/status', member)).status, 404);
  assert.equal((await call(contractRoute + '/ocr', member)).status, 404);
  assert.equal((await write('POST', contractRoute + '/ocr', member)).status, 404);
  assert.equal((await call(contractRoute, member)).status, 404);
  assert.equal((await writeContract(member)).status, 404);
  assert.equal((await write('DELETE', contractRoute, member)).status, 404);
  const memberObjects = await (await call('/api/objects', member)).json();
  assert.deepEqual(memberObjects.map(({ id, role }) => [id, role]), [[first.id, 'viewer']]);
  assert.equal((await call(`/api/objects/${first.id}/meters`, member)).status, 200);
  assert.equal((await write('PUT', gasRoute, member, { tariff })).status, 404);
  assert.equal((await write('PUT', utilityRoute, member, { tariff: waterTariff })).status, 404);
  assert.equal((await call(`/api/objects/${second.id}/readings`, member)).status, 404);
  const reading = { meter_id: firstMeter.id, meter: 1, read_at: '2024-01-01T10:00' };
  assert.equal((await write('POST', '/api/readings', member, reading)).status, 404);
  assert.equal((await write('PUT', grant, admin, { role: 'recorder' })).status, 204);
  assert.equal((await write('POST', '/api/readings', member, [reading, { ...reading, meter_id: secondMeter.id }])).status, 404);
  assert.deepEqual(await (await call(`/api/objects/${first.id}/readings`, admin)).json(), []);
  const recorded = await write('POST', '/api/readings', member, reading);
  assert.equal(recorded.status, 201);
  const readId = (await recorded.json()).id;
  assert.equal((await write('DELETE', `/api/readings/${readId}`, member)).status, 404);
  assert.equal((await write('PUT', grant, admin, { role: 'manager' })).status, 204);
  assert.equal((await call(contractRoute + '/status', member)).status, 200);
  assert.equal((await write('POST', contractRoute + '/ocr', member)).status, 202);
  assert.equal((await call(contractRoute, member)).status, 200);
  assert.equal((await writeContract(member)).status, 200);
  assert.equal((await writeContract(member, `/api/meters/${secondMeter.id}/contract-document`)).status, 404);
  assert.equal((await write('PUT', gasRoute, member, { tariff })).status, 200);
  assert.equal((await write('PUT', `/api/meters/${secondGas.id}/gas-tariff`, member, { tariff })).status, 404);
  assert.equal((await write('PUT', utilityRoute, member, { tariff: waterTariff })).status, 200);
  assert.equal((await write('PUT', `/api/meters/${secondMeter.id}/utility-tariff`, member, { tariff: waterTariff })).status, 404);
  assert.deepEqual((await (await call(`/api/objects/${first.id}/meters`, member)).json())
    .find((meter) => meter.id === firstGas.id).gasTariff, tariff);
  assert.equal((await write('DELETE', `/api/readings/${readId}`, member)).status, 204);
  assert.equal((await write('DELETE', `/api/objects/${first.id}`, member)).status, 403);

  assert.equal((await write('POST', `/api/admin/users/${memberId}/revoke-sessions`, admin)).status, 204);
  assert.equal((await call('/api/objects', member)).status, 401);
  assert.equal((await call('/api/objects', otherMemberSession)).status, 401);
  const renewed = await sessionCookie(await signIn(memberLogin));
  assert.equal((await write('PUT', `/api/admin/users/${memberId}/disabled`, admin, { disabled: true })).status, 204);
  assert.equal((await call('/api/objects', renewed)).status, 401);
  assert.match((await signIn(memberLogin)).headers.get('location'), /^\/\?login=denied&ref=[a-f0-9]{16}$/);
  const finalInfo = await (await call('/api/admin/access', admin)).json();
  assert.equal(finalInfo.users.find((user) => user.id === memberId).disabled, true);
  assert.equal(finalInfo.grants.length, 0);
  assert.ok(finalInfo.audit.some(({ action, actor_id }) => action === 'disable_account' && actor_id !== memberId));
  assert.equal(finalInfo.allAdmins, false);
  assert.deepEqual(finalInfo.audit.filter((row) => row.old_role || row.new_role).map((row) =>
    [row.old_role, row.new_role]), [['manager', null], ['recorder', 'manager'], ['viewer', 'recorder'], [null, 'viewer']]);
  assert.ok(finalInfo.audit.every((row) => row.ledger === generation.slice(0, 12)));
  assert.equal((await write('PUT', grant, admin, { role: 'viewer' })).status, 409);
  assert.equal((await call('/api/admin/access?before=bad', admin)).status, 400);
  const { db } = await import('./db.js');
  const insert = db.prepare("INSERT INTO access_audit (at, actor_id, action) VALUES (?, 1, 'revoke_sessions')");
  for (let i = 0; i < 100; i++) insert.run(Date.now());
  const firstPage = await (await call('/api/admin/access', admin)).json();
  assert.equal(firstPage.audit.length, 100);
  const older = await (await call('/api/admin/access?before=' + firstPage.auditBefore, admin)).json();
  assert.deepEqual(older.audit, finalInfo.audit);
  assert.equal(older.auditBefore, null);
  const { config } = await import('./config.js');
  const { pruneAccessAudit } = await import('./access.js');
  const previous = config.auditRetentionDays;
  try {
    config.auditRetentionDays = 1;
    insert.run(Date.now() - 2 * 86_400_000);
    pruneAccessAudit();
    assert.equal(db.prepare('SELECT count(*) AS n FROM access_audit').get().n, finalInfo.audit.length + 100);
  } finally {
    config.auditRetentionDays = previous;
  }
});

test('Google login diagnostics include a reference and exclude OAuth payload and account data', async (t) => {
  const logger = t.mock.method(console, 'warn', () => {});
  const sensitiveEmail = 'private@example.test';
  const refused = await signIn({ email: sensitiveEmail, email_verified: false });
  const result = new URL(refused.headers.get('location'), REDIRECT);
  const reference = result.searchParams.get('ref');
  assert.match(reference, /^[a-f0-9]{16}$/);
  assert.equal(logger.mock.calls.length, 1);
  const [line] = logger.mock.calls[0].arguments;
  assert.deepEqual(JSON.parse(line), {
    level: 'warn', event: 'auth.login_failed', provider: 'google-workspace',
    phase: 'authorization', reason: 'oidc_email_unverified', reference,
  });
  assert.ok(!line.includes(sensitiveEmail) && !line.includes(CLIENT_SECRET));
});

test('Google login initiation reports a safe reference on a local state write failure', async (t) => {
  const { db } = await import('./db.js');
  const logger = t.mock.method(console, 'warn', () => {});
  db.exec(`CREATE TEMP TRIGGER mock_login_state_write BEFORE INSERT ON login_states
    BEGIN SELECT RAISE(ABORT, 'diagnostic test payload'); END`);
  try {
    const refused = await call('/auth/login');
    assert.equal(refused.status, 303);
    const reference = new URL(refused.headers.get('location'), REDIRECT).searchParams.get('ref');
    const [line] = logger.mock.calls[0].arguments;
    assert.deepEqual(JSON.parse(line), {
      level: 'warn', event: 'auth.login_failed', provider: 'google-workspace',
      phase: 'start', reason: 'oidc_request_failed', reference,
    });
    assert.ok(!line.includes('diagnostic test payload'));
  } finally {
    db.exec('DROP TRIGGER mock_login_state_write');
  }
});
