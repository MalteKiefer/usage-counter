import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// A mock Pocket-ID issuer: discovery, JWKS, authorize (auto-approves), token with PKCE check.
const CLIENT_ID = 'usage-counter';
const CLIENT_SECRET = 'test-secret';
const APP_ORIGIN = 'http://127.0.0.1:3999';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-auth-'));
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const codes = new Map();
let mockUser = { email: 'anna@example.org', picture: null };
let issuer;
let issuerServer;
let server;
let base;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function signIdToken(payload) {
  const input = `${b64({ alg: 'RS256', kid: 'test', typ: 'JWT' })}.${b64(payload)}`;
  return `${input}.${crypto.sign('sha256', Buffer.from(input), privateKey).toString('base64url')}`;
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
  });
}

async function handleIssuer(req, res) {
  const url = new URL(req.url, issuer);
  if (url.pathname === '/.well-known/openid-configuration') {
    return send(res, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
    });
  }
  if (url.pathname === '/jwks') return send(res, 200, { keys: [jwk] });
  if (url.pathname === '/pic.png') return send(res, 200, Buffer.from('iVBORw0KGgo=', 'base64'), 'image/png');
  if (url.pathname === '/authorize') {
    const code = crypto.randomBytes(16).toString('base64url');
    codes.set(code, {
      nonce: url.searchParams.get('nonce'),
      challenge: url.searchParams.get('code_challenge'),
      redirectUri: url.searchParams.get('redirect_uri'),
    });
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state'));
    res.writeHead(302, { Location: back.href });
    return res.end();
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req));
    const grant = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    const pkceOk = grant && crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === grant.challenge;
    // RFC 6749 form-encodes client id and secret before the Basic encoding.
    const [id, secret] = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64')
      .toString()
      .split(':')
      .map(decodeURIComponent);
    if (id !== CLIENT_ID || secret !== CLIENT_SECRET || !grant || !pkceOk) {
      return send(res, 400, { error: 'invalid_grant' });
    }
    const now = Math.floor(Date.now() / 1000);
    const idToken = signIdToken({
      iss: issuer,
      sub: 'sub-anna',
      aud: CLIENT_ID,
      iat: now,
      exp: now + 300,
      nonce: grant.nonce,
      email: mockUser.email,
      email_verified: mockUser.emailVerified ?? true,
      name: 'Anna Beispiel',
      picture: mockUser.picture,
    });
    return send(res, 200, { access_token: 'access', token_type: 'Bearer', expires_in: 300, id_token: idToken });
  }
  send(res, 404, { error: 'not_found' });
}

before(() => new Promise((resolve) => {
  issuerServer = http.createServer((req, res) => {
    handleIssuer(req, res).catch((err) => send(res, 500, { error: err.message }));
  });
  issuerServer.listen(0, '127.0.0.1', async () => {
    issuer = `http://127.0.0.1:${issuerServer.address().port}`;
    process.env.DB_PATH = path.join(dir, 'auth.db');
    process.env.OIDC_ENABLED = 'true';
    delete process.env.OIDC_PROVIDER;
    process.env.OIDC_ISSUER_URL = issuer;
    process.env.OIDC_CLIENT_ID = CLIENT_ID;
    process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
    process.env.OIDC_REDIRECT_URL = `${APP_ORIGIN}/auth/callback`;
    process.env.OIDC_ALLOWED_EMAILS = 'anna@example.org';
    process.env.TRUSTED_PROXY_CIDRS = '127.0.0.1';
    const { app } = await import('./app.js');
    const { initAuth } = await import('./auth.js');
    await initAuth();
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}));

after(() => new Promise((resolve) => {
  server.close(() => {
    issuerServer.close(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve();
    });
  });
}));

const call = (method, url, { cookie, body, origin = APP_ORIGIN, generation, clientIp } = {}) =>
  fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(generation ? { 'X-Data-Generation': generation } : {}),
      ...(clientIp ? { 'X-Forwarded-For': clientIp } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

// Starts a sign-in the way the browser does: returns the login cookie and the callback URL after approval.
async function startLogin(extra = {}) {
  mockUser = { email: 'anna@example.org', picture: `${issuer}/pic.png`, ...extra };
  const login = await call('GET', '/auth/login');
  const loginCookie = login.headers.get('set-cookie').match(/usage_login=([^;]+)/)[0];
  const approved = await fetch(login.headers.get('location'), { redirect: 'manual' });
  return { loginCookie, callback: approved.headers.get('location').replace(APP_ORIGIN, base) };
}

// Runs the browser steps: login redirect, approval at the issuer, callback into the app.
async function signIn(email = 'anna@example.org', extra = {}) {
  const { loginCookie, callback } = await startLogin({ email, ...extra });
  return {
    res: await fetch(callback, { redirect: 'manual', headers: { Cookie: loginCookie } }),
    callback,
    loginCookie,
  };
}

const sessionCookieOf = (res) => {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(/usage_session=([^;]+)/);
  return match ? `usage_session=${match[1]}` : null;
};

test('API answers 401 without login', async () => {
  assert.equal((await call('GET', '/api/objects', { origin: null })).status, 401);
});

test('session endpoint is open, reports no user and is not cached', async () => {
  const res = await call('GET', '/api/session', { origin: null });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { auth: { enabled: true, provider: 'pocket-id' }, user: null });
});

test('login redirects to the issuer with PKCE and state', async () => {
  const res = await call('GET', '/auth/login');
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location'));
  assert.equal(location.origin, issuer);
  assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(location.searchParams.get('state'));
  assert.ok(location.searchParams.get('nonce'));
});

test('sign-in sets an HttpOnly session cookie and loads the user', async () => {
  const { res } = await signIn();
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  const header = res.headers.get('set-cookie');
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  const cookie = sessionCookieOf(res);
  const session = await (await call('GET', '/api/session', { cookie, origin: null })).json();
  assert.equal(session.user.email, 'anna@example.org');
  assert.equal(session.user.name, 'Anna Beispiel');
  assert.match(session.user.picture, /^data:image\/png;base64,/);
  assert.equal((await call('GET', '/api/objects', { cookie, origin: null })).status, 200);
});

test('session token is stored only as a hash', async () => {
  const { res } = await signIn();
  const token = sessionCookieOf(res).split('=')[1];
  const { db } = await import('./db.js');
  const rows = db.prepare('SELECT token_hash FROM sessions').all().map((r) => r.token_hash);
  assert.ok(rows.length > 0);
  assert.equal(rows.includes(token), false);
});

test('Pocket-ID keeps legacy session hashes but refuses a different issuer', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  const token = cookie.split('=')[1];
  const hash = crypto.createHash('sha256').update(token).digest('base64url');
  const { db } = await import('./db.js');
  const session = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(hash);
  assert.ok(session);
  const other = db.prepare('INSERT INTO users (issuer, sub, email, name) VALUES (?, ?, ?, ?) RETURNING id')
    .get('https://other.example.org', 'sub-anna', 'anna@example.org', 'Anna Beispiel');
  try {
    db.prepare('UPDATE sessions SET user_id = ? WHERE token_hash = ?').run(other.id, hash);
    assert.equal((await call('GET', '/api/objects', { cookie })).status, 401);
  } finally {
    db.prepare('DELETE FROM users WHERE id = ?').run(other.id);
  }
});

test('a login state works only once', async () => {
  const { callback, loginCookie } = await signIn();
  const replay = await fetch(callback, { redirect: 'manual', headers: { Cookie: loginCookie } });
  assert.match(replay.headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
});

test('callback from another browser is refused and does not use up the sign-in', async () => {
  const { loginCookie, callback } = await startLogin();
  const forged = await fetch(callback, { redirect: 'manual' });
  assert.match(forged.headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
  const genuine = await fetch(callback, { redirect: 'manual', headers: { Cookie: loginCookie } });
  assert.equal(genuine.headers.get('location'), '/');
});

test('mail address not on the allow list gets no session', async () => {
  const { res } = await signIn('eve@example.org');
  assert.match(res.headers.get('location'), /^\/\?login=denied&ref=[a-f0-9]{16}$/);
  assert.equal(sessionCookieOf(res), null);
});

test('sessions are refused when their account is no longer allowed', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  const { db } = await import('./db.js');
  const setEmail = db.prepare('UPDATE users SET email = ? WHERE sub = ?');
  setEmail.run('former@example.org', 'sub-anna');
  try {
    assert.equal((await call('GET', '/api/objects', { cookie })).status, 401);
    const session = await call('GET', '/api/session', { cookie });
    assert.deepEqual(await session.json(), { auth: { enabled: true, provider: 'pocket-id' }, user: null });
  } finally {
    setEmail.run('anna@example.org', 'sub-anna');
  }
});

test('unverified mail address gets no session', async () => {
  const { res } = await signIn('anna@example.org', { emailVerified: false });
  assert.match(res.headers.get('location'), /^\/\?login=denied&ref=[a-f0-9]{16}$/);
  assert.equal(sessionCookieOf(res), null);
});

test('picture from another host is not fetched', async () => {
  const { db } = await import('./db.js');
  db.prepare('UPDATE users SET picture = NULL').run();
  const { res } = await signIn('anna@example.org', { picture: 'http://127.0.0.1:1/evil.png' });
  const cookie = sessionCookieOf(res);
  const session = await (await call('GET', '/api/session', { cookie, origin: null })).json();
  assert.equal(session.user.picture, null);
});

test('failed picture fetch keeps the picture of an earlier sign-in', async () => {
  await signIn('anna@example.org');
  const { res } = await signIn('anna@example.org', { picture: 'http://127.0.0.1:1/evil.png' });
  const cookie = sessionCookieOf(res);
  const session = await (await call('GET', '/api/session', { cookie, origin: null })).json();
  assert.match(session.user.picture, /^data:image\/png;base64,/);
});

test('writes need the app origin', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  const body = { name: 'Haus' };
  assert.equal((await call('POST', '/api/objects', { cookie, body, origin: 'https://evil.test' })).status, 403);
  assert.equal((await call('POST', '/api/objects', { cookie, body, origin: null })).status, 403);
  const data = await call('GET', '/api/objects', { cookie });
  assert.equal(data.headers.get('cache-control'), 'private, no-store');
  const generation = data.headers.get('X-Data-Generation');
  assert.equal((await call('POST', '/api/objects', { cookie, body, generation })).status, 201);
});

test('preferences are stored per account and validated', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  const bad = await call('PUT', '/api/me/preferences', {
    cookie,
    body: { lang: 'fr', locale: 'de-DE', dates: 'dmy', currency: 'EUR' },
  });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).params.field, 'lang');
  const ok = await call('PUT', '/api/me/preferences', {
    cookie,
    body: { lang: 'en', locale: 'en-GB', dates: 'ymd', currency: 'USD' },
  });
  assert.equal(ok.status, 200);
  const session = await (await call('GET', '/api/session', { cookie, origin: null })).json();
  assert.deepEqual(session.user.prefs, { lang: 'en', locale: 'en-GB', dates: 'ymd', currency: 'USD' });
});

test('invalid saved preference JSON falls back to the defaults', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  const { db } = await import('./db.js');
  const setPrefs = db.prepare('UPDATE users SET prefs = ? WHERE sub = ?');
  setPrefs.run('{', 'sub-anna');
  try {
    const session = await (await call('GET', '/api/session', { cookie })).json();
    assert.deepEqual(session.user.prefs, { lang: 'de', locale: 'de-DE', dates: 'dmy', currency: 'EUR' });
  } finally {
    setPrefs.run('{}', 'sub-anna');
  }
});

test('signing in again ends the earlier session of the same browser', async () => {
  const { res: firstRes } = await signIn();
  const oldCookie = sessionCookieOf(firstRes);
  const { loginCookie, callback } = await startLogin();
  await fetch(callback, { redirect: 'manual', headers: { Cookie: `${loginCookie}; ${oldCookie}` } });
  assert.equal((await call('GET', '/api/objects', { cookie: oldCookie, origin: null })).status, 401);
});

test('logout ends the session', async () => {
  const { res } = await signIn();
  const cookie = sessionCookieOf(res);
  assert.equal((await call('POST', '/auth/logout', { cookie })).status, 204);
  assert.equal((await call('GET', '/api/objects', { cookie, origin: null })).status, 401);
});

test('sign-in routes are rate limited', async () => {
  let last;
  for (let i = 0; i < 61; i += 1) last = await call('GET', '/auth/login', { clientIp: '192.0.2.10' });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
  assert.equal((await call('GET', '/auth/login', { clientIp: '192.0.2.11' })).status, 302);
  assert.equal((await call('GET', '/auth/callback', { clientIp: '192.0.2.10' })).status, 303);
});
