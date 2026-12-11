import { DOMParser } from '@xmldom/xmldom';
import { SAML } from '@node-saml/node-saml';
import { currentSamlKeys } from './saml-config.js';

export const SAML_CALLBACK = '/auth/saml/callback';
export const SAML_LOGIN_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_MS = 30_000;
const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const EMAIL_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

// The database consumes the browser's login state once. Keep the library's request cache scoped to
// that login so untrusted InResponseTo values cannot read or remove requests from another login.
export function samlClient(config, requestId, requestInstant = null) {
  let instant = requestInstant;
  async function consume(key) {
    if (key !== requestId) return null;
    const value = instant;
    instant = null;
    return value;
  }
  const idpCert = [...new Set(currentSamlKeys(config).map((key) => key.pem))];
  if (requestId !== undefined && !idpCert.length) throw new Error('SAML signing keys are unavailable');
  return new SAML({
    callbackUrl: config.acsUrl,
    entryPoint: config.entryPoint,
    issuer: config.entityId,
    audience: config.entityId,
    idpIssuer: config.idpIssuer,
    idpCert,
    identifierFormat: EMAIL_FORMAT,
    disableRequestedAuthnContext: true,
    wantAuthnResponseSigned: true,
    wantAssertionsSigned: false,
    validateInResponseTo: 'always',
    requestIdExpirationPeriodMs: SAML_LOGIN_TTL_MS,
    maxAssertionAgeMs: SAML_LOGIN_TTL_MS,
    acceptedClockSkewMs: CLOCK_SKEW_MS,
    generateUniqueId: () => requestId,
    cacheProvider: {
      async saveAsync(key, value) {
        if (key !== requestId) return null;
        instant = value;
        return { value, createdAt: Date.now() };
      },
      async getAsync(key) { return key === requestId ? instant : null; },
      removeAsync: consume,
      consumeAsync: consume,
    },
  });
}

export class SamlValidationError extends Error {
  constructor(reason) {
    super('Invalid SAML response');
    this.reason = reason;
  }
}

function invalidResponse(reason = 'saml_response_structure_invalid') {
  throw new SamlValidationError(reason);
}

function parseXml(xml) {
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) invalidResponse('saml_xml_invalid');
  return new DOMParser({ errorHandler: () => invalidResponse('saml_xml_invalid') }).parseFromString(xml, 'application/xml').documentElement;
}

function children(parent, name, namespace = ASSERTION) {
  return Array.from(parent.childNodes).filter((node) => node.namespaceURI === namespace && node.localName === name);
}

function onlyChild(parent, name, namespace) {
  const nodes = children(parent, name, namespace);
  if (nodes.length !== 1) invalidResponse();
  return nodes[0];
}

function isTimely(element, now) {
  const notBefore = element.getAttribute('NotBefore');
  const expiry = Date.parse(element.getAttribute('NotOnOrAfter'));
  return expiry > now - CLOCK_SKEW_MS && (!notBefore || Date.parse(notBefore) <= now + CLOCK_SKEW_MS);
}

function isCurrent(element, now) {
  const issued = Date.parse(element.getAttribute('IssueInstant'));
  return element.getAttribute('Version') === '2.0'
    && issued <= now + CLOCK_SKEW_MS && issued > now - SAML_LOGIN_TTL_MS - CLOCK_SKEW_MS;
}

const providerDiagnostics = new Map([
  ['Invalid document signature', 'saml_signature_invalid'],
  ['Invalid signature', 'saml_signature_invalid'],
  ['Invalid signature: multiple assertions', 'saml_signature_invalid'],
  ['SAML assertion has no AudienceRestriction', 'saml_audience_missing'],
  ['SAML assertion AudienceRestriction has no Audience value', 'saml_audience_missing'],
  ['SAML assertion not yet valid', 'saml_assertion_timestamp_invalid'],
  ['SAML assertion expired: clocks skewed too much', 'saml_assertion_timestamp_invalid'],
  ['SAML assertion expired: assertion too old', 'saml_assertion_timestamp_invalid'],
  ['InResponseTo does not match subjectInResponseTo', 'saml_request_mismatch'],
  ['SubjectInResponseTo is not valid', 'saml_request_mismatch'],
  ['InResponseTo is not valid', 'saml_request_mismatch'],
  ['No valid subject confirmation found among those available in the SAML assertion', 'saml_subject_confirmation_invalid'],
]);

export async function samlEmail(config, samlResponse, requestId, requestInstant) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(samlResponse)) invalidResponse('saml_encoding_invalid');
  let xml;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(samlResponse, 'base64'));
  } catch {
    invalidResponse('saml_encoding_invalid');
  }
  const response = parseXml(xml);
  const now = Date.now();
  if (response?.namespaceURI !== PROTOCOL || response.localName !== 'Response') invalidResponse();
  if (!isCurrent(response, now)) invalidResponse('saml_response_timestamp_invalid');
  if (response.getAttribute('Destination') !== config.acsUrl) invalidResponse('saml_destination_mismatch');
  if (response.getAttribute('InResponseTo') !== requestId) invalidResponse('saml_request_mismatch');
  if (onlyChild(response, 'Issuer').textContent !== config.idpIssuer) invalidResponse('saml_issuer_mismatch');
  const status = onlyChild(response, 'Status', PROTOCOL);
  if (onlyChild(status, 'StatusCode', PROTOCOL).getAttribute('Value') !== SUCCESS) invalidResponse('saml_provider_rejected');

  // Validation requires the signature to cover this whole Response. Use the library's verified
  // Assertion, rather than its attributes on the profile object, as the source for NameID.
  const validator = samlClient(config, requestId, requestInstant);
  let result;
  try {
    result = await validator.validatePostResponseAsync({ SAMLResponse: samlResponse });
  } catch (error) {
    if (error?.message?.startsWith('SAML assertion audience mismatch.')) invalidResponse('saml_audience_mismatch');
    invalidResponse(providerDiagnostics.get(error?.message) ?? 'saml_assertion_validation_failed');
  }
  const { profile, loggedOut } = result;
  if (loggedOut || profile?.inResponseTo !== requestId) invalidResponse('saml_request_mismatch');
  const assertion = parseXml(profile.getAssertionXml());
  if (assertion?.namespaceURI !== ASSERTION || assertion.localName !== 'Assertion' || !isCurrent(assertion, now)
    || onlyChild(assertion, 'Issuer').textContent !== config.idpIssuer) invalidResponse();
  const subject = onlyChild(assertion, 'Subject');
  const conditions = onlyChild(assertion, 'Conditions');
  const confirmations = children(subject, 'SubjectConfirmation');
  const confirmed = confirmations.some((confirmation) => {
    if (confirmation.getAttribute('Method') !== BEARER) return false;
    const data = onlyChild(confirmation, 'SubjectConfirmationData');
    return data.getAttribute('Recipient') === config.acsUrl && data.getAttribute('InResponseTo') === requestId
      && isTimely(data, now);
  });
  if (!confirmed) invalidResponse('saml_subject_confirmation_invalid');
  if (!isTimely(conditions, now)) invalidResponse('saml_assertion_timestamp_invalid');
  const name = onlyChild(subject, 'NameID');
  if (name.getAttribute('Format') !== EMAIL_FORMAT || name.getElementsByTagName('*').length
    || !/^[^\s@]+@[^\s@]+$/.test(name.textContent)) invalidResponse('saml_email_name_id_invalid');
  return name.textContent.toLowerCase();
}
