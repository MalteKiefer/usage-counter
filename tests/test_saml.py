"""Synthetic Workspace identity provider. No Google account or external connection needed."""

import base64
import json
import re
import time
import zlib
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from lxml import etree
from signxml import XMLSigner

from backend import auth, saml

APP = "https://localhost"
ACS = APP + saml.ACS
GOOGLE = "https://accounts.google.com"
ISSUER = GOOGLE + "/o/saml2?idpid=TestIdP"
ENTITY = APP + "/auth/saml/metadata"
ACCOUNT = "anna@example.org"


def identity_provider():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "Test IdP")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=3))
        .sign(key, hashes.SHA256())
    )
    return key, cert


@pytest.fixture(scope="module")
def identity():
    return identity_provider()


def metadata(cert):
    der = base64.b64encode(cert.public_bytes(serialization.Encoding.DER)).decode()
    return f"""<md:EntityDescriptor xmlns:md="{saml.METADATA}" entityID="{ISSUER}">
      <md:IDPSSODescriptor protocolSupportEnumeration="{saml.PROTOCOL}">
        <md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="{saml.SIGNATURE}">
          <ds:X509Data><ds:X509Certificate>{der}</ds:X509Certificate></ds:X509Data>
        </ds:KeyInfo></md:KeyDescriptor>
        <md:SingleSignOnService Binding="{saml.REDIRECT}" Location="{GOOGLE}/o/saml2/idp?idpid=TestIdP"/>
      </md:IDPSSODescriptor></md:EntityDescriptor>"""


@pytest.fixture
def env(tmp_path, identity, pg_env):
    path = tmp_path / "idp.xml"
    path.write_text(metadata(identity[1]))
    return {
        **pg_env,
        "SAML_ENABLED": "true",
        "SAML_IDP_METADATA_FILE": str(path),
        "SAML_ACS_URL": ACS,
        "OIDC_ALLOWED_EMAILS": ACCOUNT,
    }


def signed(identity, request_id, **options):
    key, cert = identity
    now = time.time()
    issued = saml.instant(now + options.get("issued", 0))
    expiry = saml.instant(now + options.get("expiry", 120))
    issuer = options.get("issuer", ISSUER)
    doc = etree.fromstring(
        f"""
    <samlp:Response xmlns:samlp="{saml.PROTOCOL}" xmlns:saml="{saml.ASSERTION}"
        ID="{request_id}_response" Version="2.0" InResponseTo="{request_id}"
        Destination="{options.get("destination", ACS)}" IssueInstant="{issued}">
      <saml:Issuer>{issuer}</saml:Issuer>
      <samlp:Status><samlp:StatusCode Value="{saml.SUCCESS}"/></samlp:Status>
      <saml:Assertion ID="{request_id}_assertion" Version="2.0" IssueInstant="{issued}">
        <saml:Issuer>{issuer}</saml:Issuer>
        <saml:Subject>
          <saml:NameID Format="{options.get("format", saml.EMAIL)}">{options.get("email", ACCOUNT.title())}</saml:NameID>
          <saml:SubjectConfirmation Method="{saml.BEARER}">
            <saml:SubjectConfirmationData Recipient="{options.get("recipient", ACS)}"
                InResponseTo="{options.get("subject_request", request_id)}" NotOnOrAfter="{expiry}"/>
          </saml:SubjectConfirmation>
        </saml:Subject>
        <saml:Conditions NotOnOrAfter="{expiry}">
          <saml:AudienceRestriction><saml:Audience>{options.get("audience", ENTITY)}</saml:Audience></saml:AudienceRestriction>
        </saml:Conditions>
        <saml:AuthnStatement AuthnInstant="{issued}"/>
        <saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>{ACCOUNT}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>
      </saml:Assertion>
    </samlp:Response>""".encode()
    )
    target = request_id + ("_assertion" if options.get("assertion_only") else "_response")
    signed_xml = XMLSigner(c14n_algorithm="http://www.w3.org/2001/10/xml-exc-c14n#").sign(
        doc,
        key=key,
        cert=cert.public_bytes(serialization.Encoding.PEM),
        reference_uri="#" + target,
        id_attribute="ID",
    )
    return base64.b64encode(etree.tostring(signed_xml)).decode()


def test_signed_response_and_issuer_binding(env, identity):
    config = auth.configure(env)
    assert config.provider == auth.SAML_PROVIDER
    assert json.loads(config.issuer) == [auth.SAML_PROVIDER, ISSUER, ENTITY]
    assert config.saml.signing_status()["activeKeys"] == 1
    assert config.saml.signing_status()["expiresSoon"]
    assert saml.email(config.saml, signed(identity, "_requested"), "_requested") == ACCOUNT
    with pytest.raises(saml.InvalidResponse, match="request_mismatch"):
        saml.email(config.saml, signed(identity, "_other"), "_requested")


@pytest.mark.parametrize(
    ("field", "value", "reason"),
    [
        ("destination", "https://other.example.org", "destination_mismatch"),
        ("recipient", "https://other.example.org", "subject_confirmation_invalid"),
        ("subject_request", "_wrong", "subject_confirmation_invalid"),
        ("issuer", "https://another.example.org", "issuer_mismatch"),
        ("audience", "https://another.example.org", "audience_mismatch"),
        ("expiry", -300, "timestamp_invalid"),
        ("issued", -600, "timestamp_invalid"),
        ("format", "other", "email_name_id_invalid"),
        ("assertion_only", True, "signature_invalid"),
    ],
)
def test_saml_requires_signed_current_response(env, identity, field, value, reason):
    config = auth.configure(env)
    with pytest.raises(saml.InvalidResponse, match=reason):
        saml.email(config.saml, signed(identity, "_test", **{field: value}), "_test")


def test_only_current_metadata_keys_are_accepted(env, identity, tmp_path):
    rotated = identity_provider()
    path = tmp_path / "next.xml"
    path.write_text(metadata(rotated[1]).replace(' use="signing"', ""))
    config = auth.configure({**env, "SAML_IDP_ROTATION_METADATA_FILE": str(path)})
    assert config.saml.signing_status()["activeKeys"] == 2
    assert config.saml.signing_status(time.time() + 4 * 86400)["activeKeys"] == 0
    assert saml.email(config.saml, signed(rotated, "_1"), "_1") == ACCOUNT
    with pytest.raises(saml.InvalidResponse, match="signature_invalid"):
        saml.email(auth.configure(env).saml, signed(rotated, "_1"), "_1")
    path.write_text(metadata(rotated[1]).replace("TestIdP", "OtherIdP"))
    with pytest.raises(ValueError, match="match"):
        auth.configure({**env, "SAML_IDP_ROTATION_METADATA_FILE": str(path)})


def test_invalid_metadata_and_parameters_are_rejected(env, identity, tmp_path):
    path = tmp_path / "invalid.xml"
    valid = metadata(identity[1])
    for xml in [
        "<malformed",
        "<xml/>",
        "<!DOCTYPE EntityDescriptor><EntityDescriptor/>",
        valid.replace("accounts.google.com", "example.org"),
        valid.replace('use="signing"', 'use="encryption"'),
        valid.replace("entityID=", 'validUntil="2000-01-01T00:00:00Z" entityID='),
        "a" * (128 * 1024 + 1),
    ]:
        path.write_text(xml)
        with pytest.raises(ValueError):
            auth.configure({**env, "SAML_IDP_METADATA_FILE": str(path)})
    for extra in [
        {"SAML_IDP_METADATA_FILE": str(tmp_path)},
        {"SAML_IDP_METADATA_FILE": ""},
        {"OIDC_ALLOWED_EMAILS": ""},
        {"OIDC_ENABLED": "true"},
        *(
            {"SAML_ACS_URL": url}
            for url in [ACS + "?x=1", ACS + "#x", "http://localhost" + saml.ACS, APP + "/login"]
        ),
    ]:
        with pytest.raises(ValueError):
            auth.configure({**env, **extra})


@pytest.fixture
def client(env):
    from backend.main import create_app

    with TestClient(create_app(env), base_url=APP, follow_redirects=False) as http:
        yield http


def login(client):
    start = client.get("/auth/login")
    assert start.status_code == 302
    query = parse_qs(urlsplit(start.headers["location"]).query)
    assert query["idpid"] == ["TestIdP"]
    relay_state = query["RelayState"][0]
    assert client.cookies.get(auth.SAML_LOGIN_COOKIE) == relay_state
    assert "SameSite=None" in start.headers["set-cookie"]
    root = etree.fromstring(zlib.decompress(base64.b64decode(query["SAMLRequest"][0]), wbits=-15))
    assert root.get("AssertionConsumerServiceURL") == ACS
    assert root.find(saml.A + "Issuer").text == ENTITY
    return relay_state, root.get("ID")


def submit(client, state, body):
    return client.post(saml.ACS, data={"RelayState": state, "SAMLResponse": body}, headers={"Origin": GOOGLE})


def test_google_callback_is_bound_and_single_use(client, identity, caplog):
    assert client.get("/api/session").json() == {
        "auth": {"enabled": True, "provider": auth.SAML_PROVIDER},
        "user": None,
    }
    assert client.get("/auth/callback").status_code == 404
    meta = client.get("/auth/saml/metadata")
    assert meta.headers["content-type"].startswith("application/samlmetadata+xml")
    assert etree.fromstring(meta.content).get("entityID") == ENTITY
    state, request_id = login(client)
    body = signed(identity, request_id)
    client.cookies.clear()
    assert "login=failed" in submit(client, state, body).headers["location"]
    client.cookies.set(auth.SAML_LOGIN_COOKIE, state)
    response = submit(client, state, body)
    assert response.status_code == 303 and response.headers["location"] == "/"
    assert client.get("/api/session").json()["user"]["email"] == ACCOUNT
    status = client.get("/api/admin/access").json()["saml"]
    assert status["activeKeys"] == 1 and status["expiresSoon"]
    auth.tick(client.app)
    assert "auth.signing_keys_expiring" in caplog.text and ACCOUNT not in caplog.text
    assert "login=failed" in submit(client, state, body).headers["location"]
    assert client.post("/auth/logout", headers={"Origin": GOOGLE}).status_code == 403
    assert client.post("/auth/logout", headers={"Origin": APP}).status_code == 204


def test_reauthentication_retires_initiating_session_even_when_callback_omits_cookie(client, identity):
    def complete():
        state, request_id = login(client)
        client.cookies.delete("__Host-usage_saml_session")
        response = submit(client, state, signed(identity, request_id))
        assert response.headers["location"] == "/"
        return response.cookies["__Host-usage_saml_session"]

    old = complete()
    new = complete()
    for token, present in [(old, False), (new, True)]:
        client.cookies.clear()
        client.cookies.set("__Host-usage_saml_session", token)
        assert bool(client.get("/api/session").json()["user"]) is present


def test_saml_diagnostics_use_references_without_protocol_data(client, identity, caplog):
    state, request_id = login(client)
    bad_audience = "https://confidential.example.org"
    body = signed(identity, request_id, audience=bad_audience)
    for payload, status in [
        ({}, 415),
        ({"data": {"A": "1", "B": "2", "C": "3"}}, 413),
        ({"data": {"A": "X" * (128 * 1024)}}, 413),
        ({"data": {"A": "X" * (256 * 1024)}}, 413),
    ]:
        reply = client.post(saml.ACS, headers={"Origin": GOOGLE}, **payload)
        assert reply.status_code == status
        assert re.fullmatch("[a-f0-9]{16}", reply.headers["x-login-reference"])
    for variant in [saml.ACS + "/", saml.ACS + "?extra=1"]:
        assert client.post(variant, headers={"Origin": GOOGLE}).status_code == 403
    assert client.post(saml.ACS.upper(), headers={"Origin": GOOGLE}).status_code in (403, 405)
    ref = submit(client, state, body).headers["location"].split("ref=")[-1]
    assert re.fullmatch("[a-f0-9]{16}", ref)
    assert ref in caplog.text and "saml_audience_mismatch" in caplog.text
    assert body not in caplog.text and bad_audience not in caplog.text and ACCOUNT not in caplog.text
    state, request_id = login(client)
    response = submit(client, state, signed(identity, request_id, email="unknown@example.test"))
    assert "login=denied" in response.headers["location"]


def test_saml_login_across_web_replicas(env, client, identity):
    from backend.main import create_app

    state, request_id = login(client)
    body = signed(identity, request_id)
    with TestClient(create_app(env), base_url=APP, follow_redirects=False) as replica:
        replica.cookies.update(client.cookies)
        response = submit(replica, state, body)
        assert response.status_code == 303 and response.headers["location"] == "/"
        client.cookies.update(response.cookies)
        assert client.get("/api/session").json()["user"]["email"] == ACCOUNT
        assert "login=failed" in submit(client, state, body).headers["location"]
