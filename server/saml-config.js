import { X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';

const METADATA_NS = 'urn:oasis:names:tc:SAML:2.0:metadata';
const SIGNATURE_NS = 'http://www.w3.org/2000/09/xmldsig#';
const SAML_PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const GOOGLE_ORIGIN = 'https://accounts.google.com';
const METADATA_LIMIT_BYTES = 128 * 1024;

function elements(parent, namespace, name) {
  return Array.from(parent.childNodes).filter((node) => node.namespaceURI === namespace && node.localName === name);
}

function certificate(text) {
  const clean = text.replace(/\s/g, '');
  if (!/^[\w+/]+={0,2}$/.test(clean)) throw new Error('Invalid SAML signing certificate');
  const cert = new X509Certificate(Buffer.from(clean, 'base64'));
  if (cert.publicKey.asymmetricKeyType !== 'rsa' || cert.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('SAML signing certificates must use RSA keys of at least 2048 bits');
  }
  return { pem: cert.toString(), from: cert.validFromDate.getTime(), until: cert.validToDate.getTime() };
}

function readMetadata(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > METADATA_LIMIT_BYTES) {
      throw new Error('SAML_IDP_METADATA_FILE must be a regular file no larger than 128 KB');
    }
    const buffer = Buffer.alloc(METADATA_LIMIT_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = readSync(fd, buffer, offset, buffer.length - offset);
      if (bytes === 0) break;
      offset += bytes;
    }
    if (offset > METADATA_LIMIT_BYTES) throw new Error('SAML metadata must fit in 128 KB');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

function googleMetadata(file, allowExpired = false) {
  const xml = readMetadata(file);
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error('SAML metadata cannot contain a DTD or entity declarations');
  }
  function malformed() {
    throw new Error('SAML_IDP_METADATA_FILE must contain valid XML');
  }
  const { documentElement: root } = new DOMParser({ errorHandler: malformed }).parseFromString(xml, 'application/xml');
  if (root?.namespaceURI !== METADATA_NS || root.localName !== 'EntityDescriptor') {
    throw new Error('Expected Google SAML EntityDescriptor metadata');
  }
  const validUntil = root.getAttribute('validUntil');
  const metadataUntil = validUntil ? Date.parse(validUntil) : Infinity;
  if (Number.isNaN(metadataUntil) || (!allowExpired && metadataUntil <= Date.now())) {
    throw new Error('Google SAML metadata is expired or has an invalid expiry date');
  }
  const idpIssuer = root.getAttribute('entityID');
  const issuer = URL.parse(idpIssuer);
  if (issuer?.origin !== GOOGLE_ORIGIN || issuer.pathname !== '/o/saml2' || issuer.username || issuer.password || issuer.hash
    || !issuer.searchParams.get('idpid')) {
    throw new Error('Expected a Google Workspace IdP entity ID in the metadata');
  }
  const idps = elements(root, METADATA_NS, 'IDPSSODescriptor')
    .filter((node) => node.getAttribute('protocolSupportEnumeration').split(/\s+/).includes(SAML_PROTOCOL));
  if (idps.length !== 1) throw new Error('Expected one Google SAML 2.0 identity provider in the metadata');

  const [idp] = idps;
  const endpoints = elements(idp, METADATA_NS, 'SingleSignOnService')
    .filter((node) => node.getAttribute('Binding') === REDIRECT_BINDING);
  const entryPoint = URL.parse(endpoints[0]?.getAttribute('Location') ?? '');
  if (endpoints.length !== 1 || entryPoint?.origin !== GOOGLE_ORIGIN || entryPoint.pathname !== '/o/saml2/idp'
    || entryPoint.username || entryPoint.password || entryPoint.hash
    || entryPoint.searchParams.get('idpid') !== issuer.searchParams.get('idpid')) {
    throw new Error('Expected the matching Google SAML redirect endpoint in the metadata');
  }

  const signingKeys = elements(idp, METADATA_NS, 'KeyDescriptor')
    .filter((key) => ['', 'signing'].includes(key.getAttribute('use')))
    .flatMap((key) => Array.from(key.getElementsByTagNameNS(SIGNATURE_NS, 'X509Data')))
    .map((data) => elements(data, SIGNATURE_NS, 'X509Certificate')[0])
    .filter(Boolean)
    .map((entry) => certificate(entry.textContent))
    .map((key) => ({ ...key, until: Math.min(key.until, metadataUntil) }));
  if (!signingKeys.length) throw new Error('Google SAML metadata must include a signing certificate');

  return { idpIssuer, entryPoint: entryPoint.href, signingKeys };
}

export function googleSamlConfig(env) {
  if (!env.SAML_IDP_METADATA_FILE) throw new Error('SAML_ENABLED=true requires SAML_IDP_METADATA_FILE');
  const acs = URL.parse(env.SAML_ACS_URL ?? '');
  if (acs?.protocol !== 'https:' || acs.pathname !== '/auth/saml/callback'
    || acs.username || acs.password || acs.search || acs.hash) {
    throw new Error('SAML_ACS_URL must be an HTTPS URL ending in /auth/saml/callback with no query or fragment');
  }
  const rotationFile = env.SAML_IDP_ROTATION_METADATA_FILE;
  const primary = googleMetadata(env.SAML_IDP_METADATA_FILE, Boolean(rotationFile));
  const rotation = rotationFile ? googleMetadata(rotationFile, true) : null;
  if (rotation && (rotation.idpIssuer !== primary.idpIssuer || rotation.entryPoint !== primary.entryPoint)) {
    throw new Error('Google SAML rotation metadata must match the configured identity provider');
  }
  const signingKeys = [...primary.signingKeys, ...(rotation?.signingKeys ?? [])];
  if (!currentSamlKeys({ signingKeys }).length) {
    throw new Error('Google SAML metadata must include a current signing certificate');
  }
  return {
    enabled: true,
    acsUrl: acs.href,
    entityId: new URL('/auth/saml/metadata', acs).href,
    idpIssuer: primary.idpIssuer,
    entryPoint: primary.entryPoint,
    signingKeys,
  };
}

export function currentSamlKeys(config, now = Date.now()) {
  return config.signingKeys.filter((key) => key.from <= now && key.until > now);
}

export function samlSigningStatus(config, now = Date.now()) {
  const keys = currentSamlKeys(config, now);
  const expiry = keys.length ? Math.max(...keys.map((key) => key.until)) : null;
  return {
    activeKeys: new Set(keys.map((key) => key.pem)).size,
    usableUntil: expiry == null ? null : new Date(expiry).toISOString(),
    expiresSoon: expiry != null && expiry - now <= 30 * 24 * 60 * 60 * 1000,
  };
}
