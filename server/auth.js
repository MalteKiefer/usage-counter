import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import * as client from 'openid-client';
import { db } from './db.js';
import { config } from './config.js';
import { SAML_CALLBACK, SAML_LOGIN_TTL_MS, samlClient, samlEmail } from './saml.js';
import { DEFAULT_PREFS, normalizePrefs, prefsError } from '../src/lib/locale.js';

const { oidc, saml } = config;
export const authEnabled = oidc.enabled || saml.enabled;
const samlProvider = 'google-workspace-saml';
const samlIssuer = JSON.stringify([samlProvider, saml.idpIssuer, saml.entityId]);
const google = oidc.provider === 'google-workspace';
const COOKIE = saml.enabled ? '__Host-usage_saml_session' : 'usage_session';
// Ties the callback to the browser that started the sign-in (login CSRF).
const LOGIN_COOKIE = 'usage_login';
const SAML_COOKIE = '__Host-usage_saml_login';
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = oidc.sessionDays * DAY_MS;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const PICTURE_LIMIT_BYTES = 256 * 1024;
const PICTURE_TIMEOUT_MS = 5000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const issuerUrl = oidc.issuerUrl ? new URL(oidc.issuerUrl) : null;
const issuerOrigin = issuerUrl?.origin ?? null;
const redirectUrl = saml.enabled ? saml.acsUrl : oidc.redirectUrl;
const appOrigin = redirectUrl ? new URL(redirectUrl).origin : null;
const allowedEmails = new Set(oidc.allowedEmails);
let oidcConfig = null;

const stmt = {
  insertLogin: db.prepare('INSERT INTO login_states (state, nonce, verifier, created_at) VALUES (?, ?, ?, ?)'),
  takeLogin: db.prepare('DELETE FROM login_states WHERE state = ? RETURNING nonce, verifier, created_at'),
  purgeLogins: db.prepare('DELETE FROM login_states WHERE created_at < ?'),
  // A failed picture fetch keeps the picture stored at an earlier sign-in.
  upsertUser: db.prepare(`
    INSERT INTO users (issuer, sub, email, name, picture) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (issuer, sub) DO UPDATE SET email = excluded.email, name = excluded.name,
      picture = COALESCE(excluded.picture, users.picture)
    RETURNING id`),
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  // The picture is a large data URL, so it is read only for the session view, not on every API call.
  sessionUser: db.prepare(`
    SELECT u.id, u.email, u.name, u.prefs, u.issuer FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`),
  pictureOf: db.prepare('SELECT picture FROM users WHERE id = ?'),
  removeSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  setPrefs: db.prepare('UPDATE users SET prefs = ? WHERE id = ?'),
};

const hash = (value) => crypto.createHash('sha256').update(value).digest('base64url');
const samlStateKey = (state) => 'saml:' + hash(samlIssuer) + ':' + hash(state);

// Bind Google sessions to their configuration while keeping legacy Pocket-ID token hashes readable.
function sessionHash(token) {
  if (saml.enabled) return hash(JSON.stringify([samlIssuer, token]));
  if (google) return hash(JSON.stringify([oidc.provider, oidc.issuerUrl, oidc.clientId, oidc.workspaceDomain, token]));
  return hash(token);
}

function readCookie(req, name) {
  const pair = (req.get('Cookie') ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : null;
}

function setCookie(name, value, path, maxAgeSeconds, sameSite = 'Lax') {
  return [
    `${name}=${value}`,
    `Path=${path}`,
    'HttpOnly',
    'SameSite=' + sameSite,
    `Max-Age=${maxAgeSeconds}`,
    ...(saml.enabled || oidc.cookieSecure ? ['Secure'] : []),
  ].join('; ');
}

// Discovery runs once at start-up, so a wrong issuer stops the server instead of failing every sign-in.
export async function initAuth() {
  if (!oidc.enabled) return;
  const authenticate = google ? client.ClientSecretPost(oidc.clientSecret) : client.ClientSecretBasic(oidc.clientSecret);
  const execute = [];
  if (issuerUrl.protocol === 'http:') execute.push(client.allowInsecureRequests);
  if (google) execute.push(client.enableNonRepudiationChecks);
  oidcConfig = await client.discovery(issuerUrl, oidc.clientId, undefined, authenticate, { execute });
}

// Only API and auth paths read the session; static files never need it.
export function loadUser(req, _res, next) {
  const token = authEnabled ? readCookie(req, COOKIE) : null;
  const session = token ? stmt.sessionUser.get(sessionHash(token), Date.now()) : null;
  // Do not accept sessions from a different issuer, even when the address also appears on this allow list.
  const matchingIssuer = saml.enabled ? session?.issuer === samlIssuer
    : session && URL.canParse(session.issuer) && new URL(session.issuer).href === issuerUrl.href;
  req.user = matchingIssuer && allowedEmails.has(session.email) ? session : null;
  next();
}

export function requireLogin(req, res, next) {
  if (!authEnabled || req.user) return next();
  res.status(401).json({ error: 'auth.required' });
}

// Cookies are SameSite=Lax, and this check also refuses cross-site writes from other clients.
export function checkOrigin(req, res, next) {
  if (!authEnabled || SAFE_METHODS.has(req.method)) return next();
  // The IdP posts this form from a different site. The callback validates its separate login cookie.
  if (saml.enabled && req.method === 'POST' && req.originalUrl === SAML_CALLBACK) return next();
  if (req.get('Origin') !== appOrigin) return res.status(403).json({ error: 'origin.forbidden' });
  next();
}

// Stored preferences that no longer pass validation fall back to the defaults, so the client never gets them.
function storedPrefs(json) {
  try {
    const prefs = normalizePrefs(JSON.parse(json));
    return prefsError(prefs) ? DEFAULT_PREFS : prefs;
  } catch {
    return DEFAULT_PREFS;
  }
}

export function sessionView(user) {
  const auth = authEnabled ? { enabled: true, provider: saml.enabled ? samlProvider : oidc.provider } : { enabled: false };
  if (!user) return { auth, user: null };
  return {
    auth,
    user: {
      name: user.name,
      email: user.email,
      picture: stmt.pictureOf.get(user.id)?.picture ?? null,
      prefs: storedPrefs(user.prefs),
    },
  };
}
// The picture comes from the issuer only, with a size limit, so a user cannot point the server at other hosts.
async function fetchPicture(url) {
  if (typeof url !== 'string') return null;
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.origin !== issuerOrigin) return null;
  try {
    const res = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(PICTURE_TIMEOUT_MS) });
    const type = (res.headers.get('content-type') ?? '').split(';')[0];
    if (!res.ok || !type.startsWith('image/')) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > PICTURE_LIMIT_BYTES) return null;
      chunks.push(chunk);
    }
    return `data:${type};base64,${Buffer.concat(chunks).toString('base64')}`;
  } catch (err) {
    console.warn('Profilbild nicht geladen:', err.message);
    return null;
  }
}

export const authRouter = express.Router();

// Each sign-in starts and ends with these routes. Limiting them slows down guessing of states and codes.
const signInLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

function samlCookie(value, maxAgeSeconds) {
  return setCookie(SAML_COOKIE, value, '/', maxAgeSeconds, 'None');
}

function startSession(req, res, identity) {
  const { issuer, sub, email, name, picture } = identity;
  const user = stmt.upsertUser.get(issuer, sub, email, name, picture);
  const token = crypto.randomBytes(32).toString('base64url');
  const previous = readCookie(req, COOKIE);
  if (previous) stmt.removeSession.run(sessionHash(previous));
  const now = Date.now();
  stmt.purgeSessions.run(now);
  stmt.insertSession.run(sessionHash(token), user.id, now + SESSION_MS);
  res.append('Set-Cookie', setCookie(COOKIE, token, '/', SESSION_MS / 1000));
}

async function startSaml(res) {
  const state = crypto.randomBytes(32).toString('base64url');
  const requestId = '_' + crypto.randomBytes(24).toString('hex');
  const provider = samlClient(saml, requestId);
  const url = await provider.getAuthorizeUrlAsync(state, undefined, {});
  const instant = await provider.cacheProvider.getAsync(requestId);
  const now = Date.now();
  stmt.purgeLogins.run(now - SAML_LOGIN_TTL_MS);
  stmt.insertLogin.run(samlStateKey(state), requestId, instant, now);
  res.set('Set-Cookie', samlCookie(state, SAML_LOGIN_TTL_MS / 1000)).redirect(url);
}

authRouter.get('/auth/login', signInLimit, async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (saml.enabled) return startSaml(res);
  stmt.purgeLogins.run(Date.now() - LOGIN_TTL_MS);
  const state = client.randomState();
  const nonce = client.randomNonce();
  const verifier = client.randomPKCECodeVerifier();
  stmt.insertLogin.run(state, nonce, verifier, Date.now());
  const url = client.buildAuthorizationUrl(oidcConfig, {
    redirect_uri: oidc.redirectUrl,
    response_type: 'code',
    scope: oidc.scopes,
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    ...(google ? { hd: oidc.workspaceDomain } : {}),
  });
  res.set('Set-Cookie', setCookie(LOGIN_COOKIE, state, '/auth', LOGIN_TTL_MS / 1000)).redirect(url.href);
});

authRouter.get('/auth/callback', signInLimit, async (req, res) => {
  if (!oidc.enabled) return res.sendStatus(404);
  const current = new URL(req.originalUrl, oidc.redirectUrl);
  const state = current.searchParams.get('state');
  // Checked before the state is used up, so a forged callback cannot consume a sign-in in progress.
  if (!state || readCookie(req, LOGIN_COOKIE) !== state) return res.redirect('/?login=failed');
  const login = stmt.takeLogin.get(state);
  if (!login || login.created_at < Date.now() - LOGIN_TTL_MS) return res.redirect('/?login=failed');

  let claims;
  try {
    const tokens = await client.authorizationCodeGrant(oidcConfig, current, {
      pkceCodeVerifier: login.verifier,
      expectedState: state,
      expectedNonce: login.nonce,
    });
    claims = tokens.claims();
  } catch (err) {
    console.warn('Anmeldung abgelehnt:', err.message);
    return res.redirect('/?login=failed');
  }

  // An unverified address can be typed in by anyone, so only a verified one counts for the allow list.
  const email = typeof claims?.email === 'string' ? claims.email.toLowerCase() : '';
  // The authorization URL's hint only affects Google's UI. Check Workspace membership in the signed token.
  if (claims?.email_verified !== true || !allowedEmails.has(email)
      || (google && claims.hd !== oidc.workspaceDomain)) {
    return res.redirect('/?login=denied');
  }

  const name = String(claims.name ?? claims.preferred_username ?? email).trim().slice(0, 100);
  const picture = await fetchPicture(claims.picture);
  startSession(req, res, { issuer: claims.iss, sub: claims.sub, email, name: name || email, picture });
  res.append('Set-Cookie', setCookie(LOGIN_COOKIE, '', '/auth', 0)).redirect('/');
});

if (saml.enabled) {
  const samlForm = express.urlencoded({ extended: false, limit: '128kb', parameterLimit: 2, inflate: false });
  authRouter.post(/^\/auth\/saml\/callback$/, signInLimit, samlForm, async (req, res) => {
    if (req.originalUrl !== SAML_CALLBACK) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/x-www-form-urlencoded')) return res.sendStatus(415);
    const { RelayState: state, SAMLResponse: response } = req.body ?? {};
    if (typeof state !== 'string' || !/^[\w-]{43}$/.test(state) || readCookie(req, SAML_COOKIE) !== state
      || typeof response !== 'string') return res.redirect(303, '/?login=failed');

    const login = stmt.takeLogin.get(samlStateKey(state));
    if (!login || login.created_at <= Date.now() - SAML_LOGIN_TTL_MS) return res.redirect(303, '/?login=failed');
    res.append('Set-Cookie', samlCookie('', 0));
    let email;
    try {
      email = await samlEmail(saml, response, login.nonce, login.verifier);
    } catch {
      return res.redirect(303, '/?login=failed');
    }
    if (!allowedEmails.has(email)) return res.redirect(303, '/?login=denied');
    startSession(req, res, { issuer: samlIssuer, sub: email, email, name: email, picture: null });
    res.redirect(303, '/');
  });

  authRouter.get('/auth/saml/metadata', (_req, res) => {
    res.type('application/samlmetadata+xml').send(samlClient(saml).generateServiceProviderMetadata(null, null));
  });
}

authRouter.post('/auth/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token) stmt.removeSession.run(sessionHash(token));
  res.set('Set-Cookie', setCookie(COOKIE, '', '/', 0)).status(204).end();
});

authRouter.put('/api/me/preferences', requireLogin, (req, res) => {
  const error = prefsError(req.body);
  if (error) return res.status(422).json({ error: error.code, params: error.params });
  const prefs = normalizePrefs(req.body);
  stmt.setPrefs.run(JSON.stringify(prefs), req.user.id);
  res.json(prefs);
});
