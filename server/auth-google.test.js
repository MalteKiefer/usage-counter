import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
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
  process.env.OIDC_ENABLED = 'true';
  process.env.OIDC_PROVIDER = 'google-workspace';
  process.env.OIDC_GOOGLE_WORKSPACE_DOMAIN = DOMAIN;
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
  process.env.OIDC_REDIRECT_URL = REDIRECT;
  process.env.OIDC_ALLOWED_EMAILS = EMAIL;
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
  const cookie = login.headers.get('set-cookie').match(/usage_login=[^;]+/)[0];
  const query = new URLSearchParams({ code, state: authorization.searchParams.get('state'), iss: ISSUER });
  return call(`/auth/callback?${query}`, cookie);
}

test('Google Workspace signs in only with a verified allowlisted address and the configured Workspace claim', async () => {
  const res = await signIn();
  assert.equal(res.headers.get('location'), '/');
  assert.ok(jwksRequests > 0);
  const cookies = res.headers.get('set-cookie');
  assert.match(cookies, /Secure/);
  const cookie = cookies.match(/usage_session=[^;]+/)[0];
  const session = await (await call('/api/session', cookie)).json();
  assert.deepEqual(session.auth, { enabled: true, provider: 'google-workspace' });
  assert.equal(session.user.email, EMAIL);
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
    assert.equal(res.headers.get('location'), '/?login=denied');
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /usage_session/);
  }
});

test('Google Workspace rejects invalid signatures, audiences and nonces', async () => {
  const invalid = [
    await signIn({}, true),
    await signIn({ aud: 'wrong.apps.googleusercontent.com' }),
    await signIn({ nonce: 'wrong-nonce' }),
  ];
  for (const res of invalid) {
    assert.equal(res.headers.get('location'), '/?login=failed');
    assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /usage_session/);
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
    assert.equal((await call('/api/objects', `usage_session=${token}`)).status, 401);
  }
});
