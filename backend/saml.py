"""Google Workspace SAML 2.0, SP initiated HTTP Redirect and POST bindings."""

import base64
import binascii
import os
import re
import stat
import time
import zlib
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import parse_qs, urlencode, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
from lxml import etree
from signxml import DigestAlgorithm, SignatureConfiguration, SignatureMethod, XMLVerifier
from signxml.exceptions import SignXMLException

from .oidc import origin

PROTOCOL = "urn:oasis:names:tc:SAML:2.0:protocol"
ASSERTION = "urn:oasis:names:tc:SAML:2.0:assertion"
METADATA = "urn:oasis:names:tc:SAML:2.0:metadata"
SIGNATURE = "http://www.w3.org/2000/09/xmldsig#"
EMAIL = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"
BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer"
SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success"
REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"
POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
ACS = "/auth/saml/callback"
TTL = 300
SKEW = 30
MAX_BYTES = 128 * 1024
P, A, M, DS = (f"{{{ns}}}" for ns in (PROTOCOL, ASSERTION, METADATA, SIGNATURE))
SIGNATURE_POLICY = SignatureConfiguration(
    location="./",
    expect_references=1,
    signature_methods=frozenset(
        {SignatureMethod.RSA_SHA256, SignatureMethod.RSA_SHA384, SignatureMethod.RSA_SHA512}
    ),
    digest_algorithms=frozenset({DigestAlgorithm.SHA256, DigestAlgorithm.SHA384, DigestAlgorithm.SHA512}),
)


class InvalidResponse(ValueError):
    """Only these bounded diagnostic identifiers may reach the login log."""


@dataclass(frozen=True)
class SigningKey:
    cert: x509.Certificate
    start: float
    end: float


@dataclass(frozen=True)
class Config:
    acs: str
    entity: str
    issuer: str
    entry: str
    keys: tuple[SigningKey, ...]

    def current_keys(self, now=None):
        now = time.time() if now is None else now
        return {key.cert: key.end for key in sorted(self.keys, key=lambda k: k.end) if key.start <= now < key.end}

    def signing_status(self, now=None):
        now = time.time() if now is None else now
        current = self.current_keys(now)
        expiry = max(current.values(), default=None)
        return {
            "activeKeys": len(current),
            "usableUntil": instant(expiry) if expiry is not None else None,
            "expiresSoon": expiry is not None and expiry - now <= 30 * 86400,
        }


def instant(seconds):
    return datetime.fromtimestamp(seconds, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _timestamp(value):
    if not value or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})", value
    ):
        raise ValueError("Invalid timestamp")
    return datetime.fromisoformat(value).timestamp()


def _xml(data):
    if len(data) > MAX_BYTES or re.search(rb"<!\s*(?:DOCTYPE|ENTITY)", data, re.IGNORECASE):
        raise ValueError("SAML XML cannot contain a DTD or entity declarations")
    data.decode("utf-8", "strict")
    parser = etree.XMLParser(
        encoding="UTF-8", resolve_entities=False, no_network=True, load_dtd=False, recover=False, huge_tree=False
    )
    try:
        root = etree.fromstring(data, parser)
    except etree.XMLSyntaxError:
        raise ValueError("Expected valid XML") from None
    if root.getroottree().docinfo.doctype or parser.error_log:
        raise ValueError("Expected valid XML")
    return root


def _metadata_bytes(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("SAML_IDP_METADATA_FILE must be a regular file no larger than 128 KB")
        data = file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("SAML metadata must fit in 128 KB")
    return data


def _google_id(url, path):
    parts = urlsplit(url)
    ids = parse_qs(parts.query, keep_blank_values=True).get("idpid", [])
    if (
        parts.scheme == "https"
        and parts.netloc == "accounts.google.com"
        and parts.path == path
        and not parts.fragment
        and len(ids) == 1
        and ids[0].strip()
    ):
        return ids[0]
    return None


def _metadata(path, allow_expired):
    try:
        root = _xml(_metadata_bytes(path))
    except OSError:
        raise ValueError("SAML_IDP_METADATA_FILE must be a readable regular file") from None
    if root.tag != M + "EntityDescriptor":
        raise ValueError("Expected Google SAML EntityDescriptor metadata")
    expiry = _timestamp(root.get("validUntil")) if "validUntil" in root.attrib else float("inf")
    if not allow_expired and expiry <= time.time():
        raise ValueError("Google SAML metadata is expired")
    issuer = root.get("entityID", "")
    idp_id = _google_id(issuer, "/o/saml2")
    if not idp_id:
        raise ValueError("Expected Google Workspace IdP entity ID")
    providers = [
        p
        for p in root.findall(M + "IDPSSODescriptor")
        if PROTOCOL in p.get("protocolSupportEnumeration", "").split()
    ]
    if len(providers) != 1:
        raise ValueError("Expected one SAML 2.0 identity provider")
    endpoints = [
        p.get("Location", "")
        for p in providers[0].findall(M + "SingleSignOnService")
        if p.get("Binding") == REDIRECT
    ]
    if len(endpoints) != 1 or _google_id(endpoints[0], "/o/saml2/idp") != idp_id:
        raise ValueError("Expected a matching Google SAML redirect endpoint")
    keys = []
    for key in providers[0].findall(M + "KeyDescriptor"):
        if key.get("use", "") not in ("", "signing"):
            continue
        for data in key.iter(DS + "X509Data"):
            node = data.find(DS + "X509Certificate")
            if node is None:
                continue
            try:
                der = base64.b64decode("".join((node.text or "").split()), validate=True)
                cert = x509.load_der_x509_certificate(der)
            except ValueError:
                raise ValueError("Invalid SAML signing certificate") from None
            public_key = cert.public_key()
            if not isinstance(public_key, RSAPublicKey) or public_key.key_size < 2048:
                raise ValueError("SAML signing certificates require RSA keys with at least 2048 bits")
            keys.append(
                SigningKey(
                    cert, cert.not_valid_before_utc.timestamp(), min(expiry, cert.not_valid_after_utc.timestamp())
                )
            )
    if not keys:
        raise ValueError("Google SAML metadata must contain a signing certificate")
    return issuer, endpoints[0], keys


def configure(env):
    primary = env.get("SAML_IDP_METADATA_FILE")
    if not primary:
        raise ValueError("SAML_ENABLED=true requires SAML_IDP_METADATA_FILE")
    acs = env.get("SAML_ACS_URL", "")
    parts = urlsplit(acs)
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.path != ACS
        or parts.username is not None
        or parts.query
        or parts.fragment
        or any(c in acs for c in ("?", "#", "\\"))
        or any(c.isspace() for c in acs)
    ):
        raise ValueError("SAML_ACS_URL must be an HTTPS URL ending in /auth/saml/callback")
    rotation = env.get("SAML_IDP_ROTATION_METADATA_FILE")
    issuer, entry, keys = _metadata(primary, bool(rotation))
    if rotation:
        second_issuer, second_entry, other_keys = _metadata(rotation, True)
        if (second_issuer, second_entry) != (issuer, entry):
            raise ValueError("Google SAML rotation metadata must match the configured identity provider")
        keys.extend(other_keys)
    site = origin(acs)
    config = Config(site + ACS, site + "/auth/saml/metadata", issuer, entry, tuple(keys))
    if not config.current_keys():
        raise ValueError("Google SAML metadata must include a current signing certificate")
    return config


def metadata(config):
    root = etree.Element(M + "EntityDescriptor", nsmap={"md": METADATA}, entityID=config.entity)
    descriptor = etree.SubElement(
        root,
        M + "SPSSODescriptor",
        protocolSupportEnumeration=PROTOCOL,
        AuthnRequestsSigned="false",
        WantAssertionsSigned="false",
    )
    etree.SubElement(descriptor, M + "NameIDFormat").text = EMAIL
    etree.SubElement(
        descriptor, M + "AssertionConsumerService", Binding=POST, Location=config.acs, index="0", isDefault="true"
    )
    return etree.tostring(root, encoding="UTF-8", xml_declaration=True)


def authorize(config, request_id, relay_state, issued):
    root = etree.Element(
        P + "AuthnRequest",
        nsmap={"samlp": PROTOCOL, "saml": ASSERTION},
        ID=request_id,
        Version="2.0",
        IssueInstant=issued,
        Destination=config.entry,
        ProtocolBinding=POST,
        AssertionConsumerServiceURL=config.acs,
    )
    etree.SubElement(root, A + "Issuer").text = config.entity
    etree.SubElement(root, P + "NameIDPolicy", Format=EMAIL, AllowCreate="true")
    payload = base64.b64encode(zlib.compress(etree.tostring(root), wbits=-15)).decode("ascii")
    return config.entry + "&" + urlencode({"SAMLRequest": payload, "RelayState": relay_state})


def _only(parent, name, reason="saml_response_structure_invalid"):
    children = parent.findall(name)
    if len(children) != 1:
        raise InvalidResponse(reason)
    return children[0]


def _verify(config, root, now):
    if root.tag != P + "Response" or not root.get("ID"):
        raise InvalidResponse("saml_response_structure_invalid")
    signature = _only(root, DS + "Signature", "saml_signature_invalid")
    references = signature.findall(DS + "SignedInfo/" + DS + "Reference")
    if len(references) != 1 or references[0].get("URI") != "#" + root.get("ID"):
        raise InvalidResponse("saml_signature_invalid")
    keys = config.current_keys(now)
    if not keys:
        raise InvalidResponse("saml_no_current_signing_key")
    for cert in keys:
        try:
            verified = XMLVerifier().verify(
                root, x509_cert=cert, id_attribute="ID", expect_config=SIGNATURE_POLICY
            )
        except (SignXMLException, ValueError, etree.LxmlError):
            continue
        signed = verified.signed_xml
        if signed is not None and signed.tag == P + "Response" and signed.get("ID") == root.get("ID"):
            return signed
    raise InvalidResponse("saml_signature_invalid")


def _current(node, now, reason):
    try:
        issued = _timestamp(node.get("IssueInstant"))
    except ValueError:
        raise InvalidResponse(reason) from None
    if node.get("Version") != "2.0" or not now - TTL - SKEW < issued <= now + SKEW:
        raise InvalidResponse(reason)


def _timely(node, now):
    try:
        return _timestamp(node.get("NotOnOrAfter")) > now - SKEW and (
            "NotBefore" not in node.attrib or _timestamp(node.get("NotBefore")) <= now + SKEW
        )
    except ValueError:
        return False


def email(config, encoded, request_id, now=None):
    now = time.time() if now is None else now
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise InvalidResponse("saml_encoding_invalid") from None
    try:
        root = _xml(data)
    except ValueError:
        raise InvalidResponse("saml_xml_invalid") from None
    # Every identity and protocol field below comes from SignXML's signed root.
    response = _verify(config, root, now)
    _current(response, now, "saml_response_timestamp_invalid")
    if response.get("Destination") != config.acs:
        raise InvalidResponse("saml_destination_mismatch")
    if response.get("InResponseTo") != request_id:
        raise InvalidResponse("saml_request_mismatch")
    if _only(response, A + "Issuer").text != config.issuer:
        raise InvalidResponse("saml_issuer_mismatch")
    if _only(_only(response, P + "Status"), P + "StatusCode").get("Value") != SUCCESS:
        raise InvalidResponse("saml_provider_rejected")
    assertion = _only(response, A + "Assertion")
    _current(assertion, now, "saml_assertion_timestamp_invalid")
    if _only(assertion, A + "Issuer").text != config.issuer:
        raise InvalidResponse("saml_issuer_mismatch")
    _only(assertion, A + "AuthnStatement")
    conditions = _only(assertion, A + "Conditions")
    if not _timely(conditions, now):
        raise InvalidResponse("saml_assertion_timestamp_invalid")
    restrictions = conditions.findall(A + "AudienceRestriction")
    if not restrictions:
        raise InvalidResponse("saml_audience_missing")
    for restriction in restrictions:
        if not any(a.text == config.entity and len(a) == 0 for a in restriction.findall(A + "Audience")):
            raise InvalidResponse("saml_audience_mismatch")
    subject = _only(assertion, A + "Subject")
    for confirmation in subject.findall(A + "SubjectConfirmation"):
        if confirmation.get("Method") != BEARER:
            continue
        details = _only(confirmation, A + "SubjectConfirmationData")
        if (
            details.get("Recipient") == config.acs
            and details.get("InResponseTo") == request_id
            and _timely(details, now)
        ):
            break
    else:
        raise InvalidResponse("saml_subject_confirmation_invalid")
    name = _only(subject, A + "NameID")
    if name.get("Format") != EMAIL or len(name) or not re.fullmatch(r"[^\s@]+@[^\s@]+", name.text or ""):
        raise InvalidResponse("saml_email_name_id_invalid")
    return name.text.lower()
