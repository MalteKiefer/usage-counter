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
