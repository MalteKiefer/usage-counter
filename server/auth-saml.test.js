import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SignedXml } from 'xml-crypto';

const GOOGLE = 'https://accounts.google.com';
const ISSUER = `${GOOGLE}/o/saml2?idpid=TestIdP`;
const ENTRY_POINT = `${GOOGLE}/o/saml2/idp?idpid=TestIdP`;
const APP_ORIGIN = 'https://usage.example.org';
const CALLBACK = '/auth/saml/callback';
const ACS = `${APP_ORIGIN}${CALLBACK}`;
const ENTITY = `${APP_ORIGIN}/auth/saml/metadata`;
const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
const dir = mkdtempSync(join(tmpdir(), 'usage-saml-'));
let base;
let server;
let privateKey;
let publicCert;

before(async () => {
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  const metadataFile = join(dir, 'idp.xml');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyFile, '-out', certFile,
    '-days', '1', '-nodes', '-subj', '/CN=TestIdP'], { stdio: 'ignore' });
  privateKey = readFileSync(keyFile, 'utf8');
  publicCert = readFileSync(certFile, 'utf8');
  const cert = publicCert.replace(/-----[^-]+-----|\s/g, '');
  writeFileSync(metadataFile, `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${ISSUER}">
    <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
      <md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${cert}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo></md:KeyDescriptor>
      <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${ENTRY_POINT}"/>
    </md:IDPSSODescriptor>
  </md:EntityDescriptor>`);
  Object.assign(process.env, {
    DB_PATH: join(dir, 'auth.db'),
    OIDC_ENABLED: 'false',
    OIDC_ALLOWED_EMAILS: 'anna@example.org',
    SAML_ENABLED: 'true',
    SAML_ACS_URL: ACS,
    SAML_IDP_METADATA_FILE: metadataFile,
  });
  const { app } = await import('./app.js');
  const { initAuth } = await import('./auth.js');
  await initAuth();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

async function startLogin(previousSession) {
  const response = await fetch(`${base}/auth/login`, {
    redirect: 'manual', headers: previousSession ? { Cookie: previousSession } : {},
  });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  assert.equal(`${location.origin}${location.pathname}`, `${GOOGLE}/o/saml2/idp`);
  assert.equal(location.searchParams.get('idpid'), 'TestIdP');
  const xml = inflateRawSync(Buffer.from(location.searchParams.get('SAMLRequest'), 'base64')).toString('utf8');
  const [, id] = xml.match(/\bID="([^"]+)"/);
  assert.ok(xml.includes(`AssertionConsumerServiceURL="${ACS}"`));
  assert.ok(xml.includes(`>${ENTITY}</saml:Issuer>`));
  const state = location.searchParams.get('RelayState');
  const [cookie] = response.headers.getSetCookie();
  assert.equal(cookie, `__Host-usage_saml_login=${state}; Path=/; HttpOnly; SameSite=None; Max-Age=300; Secure`);
  return { id, state, cookie: cookie.split(';')[0] };
}

function signedResponse(id, {
  destination = ACS, recipient = ACS, audience = ENTITY, issuer = ISSUER,
  email = 'Anna@example.org', format = EMAIL_FORMAT, subjectRequestId = id,
  expiry = new Date(Date.now() + 120_000).toISOString(), signature = 'Response', issueInstant = new Date().toISOString(),
} = {}) {
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"
      xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}_response" Version="2.0"
      IssueInstant="${issueInstant}" InResponseTo="${id}" Destination="${destination}">
    <saml:Issuer>${issuer}</saml:Issuer>
    <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
    <saml:Assertion ID="${id}_assertion" Version="2.0" IssueInstant="${issueInstant}">
      <saml:Issuer>${issuer}</saml:Issuer>
      <saml:Subject>
        <saml:NameID Format="${format}">${email}</saml:NameID>
        <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
          <saml:SubjectConfirmationData InResponseTo="${subjectRequestId}" Recipient="${recipient}" NotOnOrAfter="${expiry}"/>
        </saml:SubjectConfirmation>
      </saml:Subject>
      <saml:Conditions NotOnOrAfter="${expiry}">
        <saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>
      </saml:Conditions>
      <saml:AuthnStatement AuthnInstant="${issueInstant}">
        <saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>
      </saml:AuthnStatement>
      <saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>anna@example.org</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>
    </saml:Assertion>
  </samlp:Response>`;
  const canonicalization = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  const signer = new SignedXml({
    privateKey,
    publicCert,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: canonicalization,
  });
  const target = signature === 'Response' ? '/*' : "/*/*[local-name()='Assertion']";
  signer.addReference({
    xpath: target,
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', canonicalization],
  });
  signer.computeSignature(xml, { prefix: 'ds', location: { reference: `${target}/*[local-name()='Issuer']`, action: 'after' } });
  return Buffer.from(signer.getSignedXml()).toString('base64');
}

function submit(login, signed, { cookie = login.cookie, url = CALLBACK, duplicateState = false } = {}) {
  const body = new URLSearchParams({ RelayState: login.state, SAMLResponse: signed });
  if (duplicateState) body.append('RelayState', login.state);
  return fetch(`${base}${url}`, {
    method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: GOOGLE }, body,
  });
}

test('SAML accepts an unspecified key use and rejects encryption only keys', async () => {
  const { loadConfig } = await import('./config.js');
  const xml = readFileSync(process.env.SAML_IDP_METADATA_FILE, 'utf8');
  const file = join(dir, 'key-use.xml');
  const env = { ...process.env, SAML_IDP_METADATA_FILE: file };
  writeFileSync(file, xml.replace(' use="signing"', ''));
  assert.equal(loadConfig(env).saml.signingKeys.length, 1);
  writeFileSync(file, xml.replace('use="signing"', 'use="encryption"'));
  assert.throws(() => loadConfig(env), /signing certificate/);
});

test('publishes canonical SAML metadata and keeps the OIDC callback unavailable', async () => {
  const metadata = await fetch(`${base}/auth/saml/metadata`);
  assert.equal(metadata.status, 200);
  assert.match(metadata.headers.get('content-type'), /^application\/samlmetadata\+xml/);
  const xml = await metadata.text();
  assert.ok(xml.includes(`entityID="${ENTITY}"`));
  assert.ok(xml.includes(`Location="${ACS}"`));
  assert.equal((await fetch(`${base}/auth/callback`)).status, 404);
  assert.equal((await fetch(`${base}/api/meters`)).status, 401);
  const session = await fetch(`${base}/api/session`);
  assert.deepEqual(await session.json(), { auth: { enabled: true, provider: 'google-workspace-saml' }, user: null });
});

test('accepts a signed cross-site response once and issues a secure application session', async () => {
  const login = await startLogin();
  const signed = signedResponse(login.id);
  const responses = await Promise.all([submit(login, signed), submit(login, signed)]);
  const locations = responses.map((response) => response.headers.get('location')).sort();
  assert.equal(locations[0], '/');
  assert.match(locations[1], /^\/\?login=failed&ref=[a-f0-9]{16}$/);
  const success = responses.find((response) => response.headers.get('location') === '/');
  assert.equal(success.status, 303);
  const cookies = success.headers.getSetCookie();
  assert.ok(cookies.some((cookie) => cookie.startsWith('__Host-usage_saml_login=;') && cookie.includes('Max-Age=0')));
  const sessionCookie = cookies.find((cookie) => cookie.startsWith('__Host-usage_saml_session='));
  assert.match(sessionCookie, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  const headers = { Cookie: sessionCookie.split(';')[0] };
  const session = await fetch(`${base}/api/session`, { headers });
  assert.equal((await session.json()).user.email, 'anna@example.org');
  const legacySession = await fetch(`${base}/api/session`, {
    headers: { Cookie: headers.Cookie.replace('__Host-usage_saml_session', 'usage_session') },
  });
  assert.equal((await legacySession.json()).user, null);
  assert.equal((await fetch(`${base}/auth/logout`, { method: 'POST', headers: { ...headers, Origin: GOOGLE } })).status, 403);
  assert.equal((await fetch(`${base}/auth/logout`, { method: 'POST', headers: { ...headers, Origin: APP_ORIGIN } })).status, 204);
  assert.match((await submit(login, signed)).headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
});

test('rejects unsolicited or unbound callbacks without consuming the proper login', async () => {
  const login = await startLogin();
  const other = await startLogin();
  const signed = signedResponse(login.id);
  assert.match((await submit(login, signed, { cookie: '' })).headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
  assert.match((await submit(login, signed, { cookie: other.cookie })).headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
  assert.match((await submit(other, signed)).headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
  const wrongContentType = await fetch(`${base}${CALLBACK}`, {
    method: 'POST', redirect: 'manual',
    headers: { Cookie: login.cookie, Origin: GOOGLE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ RelayState: login.state, SAMLResponse: signed }),
  });
  assert.equal(wrongContentType.status, 415);
  const tooManyFields = await submit(login, signed, { duplicateState: true });
  assert.equal(tooManyFields.status, 413);
  for (const response of [wrongContentType, tooManyFields]) {
    const reference = response.headers.get('X-Login-Reference');
    assert.match(reference, /^[a-f0-9]{16}$/);
    assert.equal(await response.text(), `Sign-in could not be completed. Reference: ${reference}`);
  }
  assert.equal((await submit(login, 'A'.repeat(128 * 1024))).status, 413);
  assert.equal((await submit(login, signed, { url: `${CALLBACK}/` })).status, 403);
  assert.equal((await submit(login, signed, { url: `${CALLBACK}?extra=1` })).status, 403);
  assert.equal((await submit(login, signed, { url: CALLBACK.toUpperCase() })).status, 403);
  assert.equal((await submit(login, signed)).headers.get('location'), '/');
});

test('requires a signed Response with correct issuer, destination, bearer recipient, audience and expiry', async () => {
  for (const [label, overrides] of Object.entries({
    signature: { signature: 'Assertion' },
    destination: { destination: `${ACS}/wrong` },
    recipient: { recipient: `${ACS}/wrong` },
    issuer: { issuer: `${ISSUER}-wrong` },
    audience: { audience: `${ENTITY}/wrong` },
    confirmation: { subjectRequestId: '_not-my-request' },
    futureIssue: { issueInstant: new Date(Date.now() + 60_000).toISOString() },
    expiry: { expiry: new Date(Date.now() - 60_000).toISOString() },
  })) {
    const login = await startLogin();
    const response = await submit(login, signedResponse(login.id, overrides));
    assert.match(response.headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/, label);
  }
  const login = await startLogin();
  const xml = Buffer.from(signedResponse(login.id), 'base64').toString('utf8');
  const tampered = Buffer.from(xml.replace('Anna@example.org', 'anna@example.org')).toString('base64');
  assert.match((await submit(login, tampered)).headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
});

test('authorizes only the email-format NameID even if an attribute names an allowed email', async () => {
  const denied = await startLogin();
  assert.match((await submit(denied, signedResponse(denied.id, { email: 'someone@example.org' })))
    .headers.get('location'), /^\/\?login=denied&ref=[a-f0-9]{16}$/);
  const wrongFormat = await startLogin();
  assert.match((await submit(wrongFormat, signedResponse(wrongFormat.id, { format: 'urn:other' })))
    .headers.get('location'), /^\/\?login=failed&ref=[a-f0-9]{16}$/);
});

test('successful cross-site SAML sign-in revokes the initiating session without that cookie on callback', async () => {
  function sessionOf(response) {
    return response.headers.getSetCookie().find((cookie) => cookie.startsWith('__Host-usage_saml_session=')).split(';')[0];
  }
  const first = await startLogin();
  const previous = sessionOf(await submit(first, signedResponse(first.id)));
  const currentSession = (cookie) => fetch(base + '/api/session', { headers: { Cookie: cookie } }).then((res) => res.json());
  const failed = await startLogin(previous);
  await submit(failed, signedResponse(failed.id, { audience: 'https://other.invalid' }));
  assert.ok((await currentSession(previous)).user);
  const replacement = await startLogin(previous);
  const next = sessionOf(await submit(replacement, signedResponse(replacement.id)));
  assert.equal((await currentSession(previous)).user, null);
  assert.ok((await currentSession(next)).user);
});

test('SAML rotation only trusts certificates and metadata active at sign-in time', async () => {
  const { currentSamlKeys, samlSigningStatus } = await import('./saml-config.js');
  const { samlClient } = await import('./saml.js');
  const { config } = await import('./config.js');
  const now = 1_000;
  const keys = [
    { pem: 'old', from: 0, until: 1_500 },
    { pem: 'new', from: 2_000, until: 3_000 },
    { pem: 'overlapping', from: 0, until: 3_000 },
  ];
  assert.deepEqual(currentSamlKeys({ signingKeys: keys }, now), [keys[0], keys[2]]);
  assert.deepEqual(currentSamlKeys({ signingKeys: keys }, 2_000), [keys[1], keys[2]]);
  assert.deepEqual(samlSigningStatus({ signingKeys: keys }, 3_000), {
    activeKeys: 0, usableUntil: null, expiresSoon: false,
  });
  const expired = { ...config.saml, signingKeys: [{ pem: 'old', from: 0, until: 1 }] };
  assert.throws(() => samlClient(expired, '_request'), /signing keys/);
  assert.match(samlClient(expired).generateServiceProviderMetadata(null, null), /EntityDescriptor/);
});

test('SAML audience failures log the bounded reason and never log the assertion or audience value', async (t) => {
  const login = await startLogin();
  const logger = t.mock.method(console, 'warn', () => {});
  const audience = 'https://private-audience.invalid';
  const signed = signedResponse(login.id, { audience });
  const result = await submit(login, signed);
  const reference = new URL(result.headers.get('location'), APP_ORIGIN).searchParams.get('ref');
  const [line] = logger.mock.calls[0].arguments;
  assert.equal(line, JSON.stringify({
    level: 'warn', event: 'auth.login_failed', provider: 'google-workspace-saml',
    phase: 'callback', reason: 'saml_audience_mismatch', reference,
  }));
});

test('running services warn before expiry and alert when no key remains', async (t) => {
  const { reportSigningStatus } = await import('./auth.js');
  const { config } = await import('./config.js');
  const logger = t.mock.method(console, 'warn', () => {});
  const expiry = Math.max(...config.saml.signingKeys.map((key) => key.until));
  reportSigningStatus(expiry - 1);
  reportSigningStatus(expiry);
  const messages = logger.mock.calls.map((call) => JSON.parse(call.arguments[0]));
  assert.equal(messages[0].event, 'auth.signing_keys_expiring');
  assert.equal(messages[1].event, 'auth.signing_keys_unavailable');
  assert.equal(messages[1].activeKeys, 0);
});
