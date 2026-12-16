import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.js';

test('defaults are safe for a local start', () => {
  const c = loadConfig({});
  assert.equal(c.port, 3001);
  assert.equal(c.host, '127.0.0.1');
  assert.deepEqual(c.allowedHosts, []);
  assert.equal(c.backupLimitMb, 25);
  assert.equal(c.oidc.enabled, false);
  assert.equal(c.oidc.provider, 'pocket-id');
});

test('rejects invalid numbers and booleans', () => {
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ BACKUP_LIMIT_MB: 'viel' }), /BACKUP_LIMIT_MB/);
  assert.throws(() => loadConfig({ OIDC_ENABLED: 'yes' }), /OIDC_ENABLED/);
});

test('ALLOWED_HOSTS is a trimmed list', () => {
  assert.deepEqual(loadConfig({ ALLOWED_HOSTS: ' nas.lan , , box.local ' }).allowedHosts, ['nas.lan', 'box.local']);
});

test('enabling OIDC requires issuer, client, secret and redirect', () => {
  assert.throws(() => loadConfig({ OIDC_ENABLED: 'true' }), /OIDC_ISSUER_URL.*OIDC_CLIENT_ID.*OIDC_REDIRECT_URL.*OIDC_ALLOWED_EMAILS/);
  const complete = {
    OIDC_ENABLED: 'true',
    OIDC_ISSUER_URL: 'https://id.example.org',
    OIDC_CLIENT_ID: 'usage',
    OIDC_CLIENT_SECRET: 'geheim',
    OIDC_REDIRECT_URL: 'https://usage.example.org/auth/callback',
    OIDC_ALLOWED_EMAILS: 'anna@example.org',
  };
  const c = loadConfig(complete);
  assert.equal(c.oidc.enabled, true);
  assert.equal(c.oidc.cookieSecure, true);
  assert.equal(loadConfig({ ...complete, OIDC_REDIRECT_URL: 'HTTPS://usage.example.org/auth/callback' }).oidc.cookieSecure, true);
  assert.equal(c.oidc.sessionDays, 7);
});

test('allowed e-mail addresses are lower-cased', () => {
  assert.deepEqual(loadConfig({ OIDC_ALLOWED_EMAILS: 'Anna@Example.org, bo@example.org' }).oidc.allowedEmails, ['anna@example.org', 'bo@example.org']);
});

test('prepared OIDC URLs must be https', () => {
  assert.throws(() => loadConfig({ OIDC_ISSUER_URL: 'http://id.example.org', OIDC_CLIENT_ID: 'x' }), /https/);
  assert.doesNotThrow(() => loadConfig({ OIDC_ISSUER_URL: 'https://id.example.org', OIDC_CLIENT_ID: 'x' }));
});

test('session cookie security follows the parsed redirect URL scheme', () => {
  assert.equal(loadConfig({ OIDC_REDIRECT_URL: 'HTTPS://usage.example.org/auth/callback' }).oidc.cookieSecure, true);
  assert.equal(loadConfig({ OIDC_REDIRECT_URL: 'http://localhost/auth/callback' }).oidc.cookieSecure, false);
});

test('secret can be read from a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const file = path.join(dir, 'secret');
  fs.writeFileSync(file, 'geheim\n');
  try {
    assert.equal(loadConfig({ OIDC_CLIENT_SECRET_FILE: file }).oidc.clientSecret, 'geheim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


const googleWorkspace = {
  OIDC_ENABLED: 'true',
  OIDC_PROVIDER: 'google-workspace',
  OIDC_GOOGLE_WORKSPACE_DOMAIN: ' Example.ORG ',
  OIDC_CLIENT_ID: 'usage.apps.googleusercontent.com',
  OIDC_CLIENT_SECRET: 'test-secret',
  OIDC_REDIRECT_URL: 'https://usage.example.org/auth/callback',
  OIDC_ALLOWED_EMAILS: 'anna@alias.example.org',
};

test('Google Workspace uses the fixed Google issuer and a canonical domain', () => {
  const c = loadConfig({ ...googleWorkspace, OIDC_ISSUER_URL: 'https://other.example.org' });
  assert.equal(c.oidc.issuerUrl, 'https://accounts.google.com');
  assert.equal(c.oidc.workspaceDomain, 'example.org');
  assert.equal(c.oidc.provider, 'google-workspace');
  assert.deepEqual(c.oidc.allowedEmails, ['anna@alias.example.org']);
});

test('rejects unknown OIDC providers and invalid or missing Google Workspace domains', () => {
  assert.throws(() => loadConfig({ OIDC_PROVIDER: 'other' }), /OIDC_PROVIDER/);
  for (const domain of ['', '*', '*.example.org', 'https://example.org', 'a@example.org', 'a_b.example.org', '127.0.0.1']) {
    assert.throws(() => loadConfig({ ...googleWorkspace, OIDC_GOOGLE_WORKSPACE_DOMAIN: domain }), /OIDC_GOOGLE_WORKSPACE_DOMAIN/);
  }
});

test('OIDC sign-in requires exact openid and email scopes', () => {
  for (const scopes of ['openid profile', 'email', 'openid email.invalid']) {
    assert.throws(() => loadConfig({ ...googleWorkspace, OIDC_SCOPES: scopes }), /OIDC_SCOPES/);
  }
  assert.doesNotThrow(() => loadConfig({ ...googleWorkspace, OIDC_SCOPES: 'openid email' }));
});

test('Google SAML requires an explicit allowlist, HTTPS callback and local metadata', () => {
  const env = { SAML_ENABLED: 'true', OIDC_ALLOWED_EMAILS: 'alice@example.org' };
  const pathEnv = { ...env, SAML_IDP_METADATA_FILE: '/missing' };
  assert.equal(loadConfig({}).saml.enabled, false);
  assert.throws(() => loadConfig({ SAML_ENABLED: 'yes' }), /SAML_ENABLED/);
  assert.throws(() => loadConfig({ ...env, OIDC_ENABLED: 'true' }), /either OIDC_ENABLED or SAML_ENABLED/);
  assert.throws(() => loadConfig({ ...env, OIDC_ALLOWED_EMAILS: '' }), /OIDC_ALLOWED_EMAILS/);
  assert.throws(() => loadConfig(env), /SAML_IDP_METADATA_FILE/);
  for (const address of [
    '', 'http://example.org/auth/saml/callback', 'https://example.org/login',
    'https://example.org/auth/saml/callback?test=1', 'https://example.org/auth/saml/callback#fragment',
    'https://user@example.org/auth/saml/callback',
  ]) {
    assert.throws(() => loadConfig({ ...pathEnv, SAML_ACS_URL: address }), /SAML_ACS_URL/);
  }
});

test('Google SAML rejects malformed XML and non-Google metadata', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-cfg-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'metadata.xml');
  const env = {
    SAML_ENABLED: 'true',
    SAML_ACS_URL: 'https://example.org/auth/saml/callback',
    SAML_IDP_METADATA_FILE: file,
    OIDC_ALLOWED_EMAILS: 'alice@example.org',
  };
  assert.throws(() => loadConfig({ ...env, SAML_IDP_METADATA_FILE: directory }), /regular file/);
  const ns = 'urn:oasis:names:tc:SAML:2.0:metadata';
  const descriptor = (issuer, attributes = '') =>
    `<EntityDescriptor xmlns="${ns}" entityID="${issuer}" ${attributes}/>`;
  for (const [xml, message] of [
    ['<!DOCTYPE EntityDescriptor><EntityDescriptor/>', /DTD or entity/],
    ['<Element', /valid XML/],
    ['<Element/>', /EntityDescriptor/],
    [`<EntityDescriptor xmlns="${ns}" entityID="https://accounts.google.com/o/saml2?idpid=test">
      <IDPSSODescriptor/></EntityDescriptor>`, /identity provider/],
    [descriptor('https://other.example.org/o/saml2?idpid=test'), /Google Workspace IdP/],
    [descriptor('https://accounts.google.com/o/saml2?idpid=test', 'validUntil="2000-01-01T00:00:00Z"'), /expired/],
    [' '.repeat(128 * 1024 + 1), /128 KB/],
  ]) {
    fs.writeFileSync(file, xml);
    assert.throws(() => loadConfig(env), message);
  }
});

test('trusted proxies use explicit IPv4 or IPv6 addresses and bounded prefixes', () => {
  assert.deepEqual(loadConfig({}).trustedProxyCidrs, []);
  assert.deepEqual(loadConfig({ TRUSTED_PROXY_CIDRS: '192.0.2.1, 2001:db8::/64' }).trustedProxyCidrs,
    ['192.0.2.1', '2001:db8::/64']);
  for (const address of ['true', 'loopback', 'proxy.example', '0.0.0.0/0', '::/0', '192.0.2.1/33', '2001:db8::/129']) {
    assert.throws(() => loadConfig({ TRUSTED_PROXY_CIDRS: address }), /TRUSTED_PROXY_CIDRS/);
  }
});

test('scoped access requires sign-in and explicit allowlisted administrators', () => {
  assert.deepEqual(loadConfig({}).access, { mode: 'shared', adminEmails: [] });
  assert.throws(() => loadConfig({ AUTH_ACCESS_MODE: 'open' }), /AUTH_ACCESS_MODE/);
  assert.throws(() => loadConfig({ AUTH_ACCESS_MODE: 'scoped' }), /requires sign-in/);
  assert.throws(() => loadConfig({ ...googleWorkspace, AUTH_ACCESS_MODE: 'scoped' }), /AUTH_ADMIN_EMAILS/);
  assert.throws(() => loadConfig({ ...googleWorkspace, AUTH_ADMIN_EMAILS: 'unlisted@example.org' }), /OIDC_ALLOWED_EMAILS/);
  assert.deepEqual(loadConfig({
    ...googleWorkspace, AUTH_ACCESS_MODE: 'scoped', AUTH_ADMIN_EMAILS: 'Anna@Alias.Example.ORG',
  }).access, { mode: 'scoped', adminEmails: ['anna@alias.example.org'] });
});

test('access policy summary reports broad roles without account or host details', async () => {
  const { accessSummary } = await import('./access-summary.js');
  assert.equal(accessSummary(loadConfig({})).warning, 'private_network_required');
  const env = {
    OIDC_ENABLED: 'true', OIDC_ISSUER_URL: 'https://issuer.example.org', OIDC_CLIENT_ID: 'test',
    OIDC_CLIENT_SECRET: 'private-secret', OIDC_REDIRECT_URL: 'https://app.example.org/auth/callback',
    OIDC_ALLOWED_EMAILS: 'reader@example.org,admin@example.org', ALLOWED_HOSTS: 'app.example.org',
  };
  const shared = accessSummary(loadConfig(env));
  assert.equal(shared.warning, 'all_accounts_are_administrators');
  assert.doesNotMatch(JSON.stringify(shared), /example\.org|private-secret/);
  const scoped = accessSummary(loadConfig({ ...env, AUTH_ACCESS_MODE: 'scoped', AUTH_ADMIN_EMAILS: 'admin@example.org' }));
  assert.equal(scoped.warning, null);
  assert.equal(scoped.namedAdmins, 1);
  assert.throws(() => loadConfig({ ACCESS_AUDIT_RETENTION_DAYS: '-1' }), /ACCESS_AUDIT_RETENTION_DAYS/);
});
