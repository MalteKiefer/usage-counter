import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { googleSamlConfig } from './saml-config.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GOOGLE_ISSUER = 'https://accounts.google.com';
const OIDC_PROVIDERS = ['pocket-id', 'google-workspace'];
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// A secret may come from the variable itself or from a file named in NAME_FILE (Docker secrets).
function secret(env, name) {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return env[name] ?? '';
}

function integer(env, name, fallback, min, max) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function boolean(env, name, fallback) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  if (['true', '1'].includes(value)) return true;
  if (['false', '0'].includes(value)) return false;
  throw new Error(`${name} must be true or false`);
}

function list(env, name) {
  return (env[name] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function trustedProxies(env) {
  const values = list(env, 'TRUSTED_PROXY_CIDRS');
  for (const value of values) {
    const [address, prefix, extra] = value.split('/');
    const family = address.includes('%') ? 0 : isIP(address);
    const bits = family === 4 ? 32 : 128;
    if (!family || extra !== undefined ||
      (prefix !== undefined && (!/^[1-9]\d{0,2}$/.test(prefix) || Number(prefix) > bits))) {
      throw new Error('TRUSTED_PROXY_CIDRS must contain IP addresses or explicit IPv4/IPv6 CIDRs');
    }
  }
  return values;
}

function authorization(env, oidc, samlEnabled) {
  const mode = env.AUTH_ACCESS_MODE || 'shared';
  if (!['shared', 'scoped'].includes(mode)) throw new Error('AUTH_ACCESS_MODE must be shared or scoped');
  const adminEmails = list(env, 'AUTH_ADMIN_EMAILS').map((email) => email.toLowerCase());
  const signIn = oidc.enabled || samlEnabled;
  if (mode === 'scoped' && (!signIn || !adminEmails.length)) {
    throw new Error('AUTH_ACCESS_MODE=scoped requires sign-in and at least one AUTH_ADMIN_EMAILS account');
  }
  if (adminEmails.length && (!signIn || !adminEmails.every((email) => oidc.allowedEmails.includes(email)))) {
    throw new Error('AUTH_ADMIN_EMAILS requires sign-in and must be included in OIDC_ALLOWED_EMAILS');
  }
  return { mode, adminEmails };
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && local);
  } catch {
    return false;
  }
}

// Reads all settings in one place and fails at start-up on invalid values.
export function loadConfig(env = process.env) {
  const provider = env.OIDC_PROVIDER || 'pocket-id';
  if (!OIDC_PROVIDERS.includes(provider)) {
    throw new Error('OIDC_PROVIDER must be pocket-id or google-workspace');
  }
  const google = provider === 'google-workspace';
  const workspaceDomain = google ? (env.OIDC_GOOGLE_WORKSPACE_DOMAIN ?? '').trim().toLowerCase() : '';
  if (workspaceDomain) {
    const labels = workspaceDomain.split('.');
    if (workspaceDomain.length > 253 || labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))
        || !/[a-z]/.test(labels.at(-1))) {
      throw new Error('OIDC_GOOGLE_WORKSPACE_DOMAIN must be a DNS domain such as example.org');
    }
  }

  const oidc = {
    enabled: boolean(env, 'OIDC_ENABLED', false),
    provider,
    issuerUrl: google ? GOOGLE_ISSUER : (env.OIDC_ISSUER_URL ?? ''),
    workspaceDomain,
    clientId: env.OIDC_CLIENT_ID ?? '',
    clientSecret: secret(env, 'OIDC_CLIENT_SECRET'),
    redirectUrl: env.OIDC_REDIRECT_URL ?? '',
    scopes: env.OIDC_SCOPES ?? 'openid profile email',
    allowedEmails: list(env, 'OIDC_ALLOWED_EMAILS').map((email) => email.toLowerCase()),
    sessionDays: integer(env, 'SESSION_DAYS', 7, 1, 30),
  };

  const samlEnabled = boolean(env, 'SAML_ENABLED', false);
  if (samlEnabled && oidc.enabled) throw new Error('Enable either OIDC_ENABLED or SAML_ENABLED, not both');
  if (samlEnabled && !oidc.allowedEmails.length) throw new Error('SAML_ENABLED=true requires OIDC_ALLOWED_EMAILS');

  // Account access requires an explicitly allowlisted email, regardless of provider.
  if (oidc.enabled) {
    const missing = [
      google ? ['OIDC_GOOGLE_WORKSPACE_DOMAIN', workspaceDomain] : ['OIDC_ISSUER_URL', oidc.issuerUrl],
      ['OIDC_CLIENT_ID', oidc.clientId],
      ['OIDC_CLIENT_SECRET (or OIDC_CLIENT_SECRET_FILE)', oidc.clientSecret],
      ['OIDC_REDIRECT_URL', oidc.redirectUrl],
      ['OIDC_ALLOWED_EMAILS', oidc.allowedEmails.length],
    ].filter(([, value]) => !value).map(([name]) => name);
    if (missing.length) throw new Error(`OIDC_ENABLED=true, but missing: ${missing.join(', ')}`);
    const scopes = oidc.scopes.trim().split(/\s+/);
    if (!scopes.includes('openid') || !scopes.includes('email')) {
      throw new Error('OIDC_SCOPES must include openid and email');
    }
  }
  if (oidc.issuerUrl && !httpsUrl(oidc.issuerUrl)) throw new Error('OIDC_ISSUER_URL must be https (or http on localhost)');
  if (oidc.redirectUrl && !httpsUrl(oidc.redirectUrl)) throw new Error('OIDC_REDIRECT_URL must be https (or http on localhost)');
  oidc.cookieSecure = Boolean(oidc.redirectUrl && new URL(oidc.redirectUrl).protocol === 'https:');

  return {
    nodeEnv: env.NODE_ENV ?? 'development',
    port: integer(env, 'PORT', 3001, 1, 65535),
    host: env.HOST ?? '127.0.0.1',
    dbPath: env.DB_PATH ?? path.join(root, 'usage.db'),
    allowedHosts: list(env, 'ALLOWED_HOSTS'),
    trustedProxyCidrs: trustedProxies(env),
    access: authorization(env, oidc, samlEnabled),
    auditRetentionDays: integer(env, 'ACCESS_AUDIT_RETENTION_DAYS', 0, 0, 36500),
    backupLimitMb: integer(env, 'BACKUP_LIMIT_MB', 25, 1, 100),
    oidc,
    saml: samlEnabled ? googleSamlConfig(env) : { enabled: false },
  };
}

export const config = loadConfig();
