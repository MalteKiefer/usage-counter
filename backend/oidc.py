"""OIDC discovery and authorization code flow for Pocket ID and Google Workspace."""

import base64
import hashlib
import json
import re
import secrets
from urllib.parse import quote_plus, urlencode, urlsplit

import httpx2
import jwt

GOOGLE_ISSUER = "https://accounts.google.com"
MAX_RESPONSE = 256 * 1024


class LoginError(Exception):
    """A fixed diagnostic code, never a provider message."""


PROVIDER_ERRORS = (
    LoginError,
    httpx2.HTTPError,
    httpx2.InvalidURL,
    jwt.PyJWTError,
    ValueError,
    TypeError,
    KeyError,
    AttributeError,
    RecursionError,
    OverflowError,
)


def origin(url):
    parts = urlsplit(url)
    local = parts.hostname in ("localhost", "127.0.0.1", "::1")
    if (
        not parts.hostname
        or parts.username is not None
        or parts.fragment
        or "\\" in url
        or any(c.isspace() or ord(c) < 32 for c in url)
        or (parts.scheme != "https" and not (parts.scheme == "http" and local))
    ):
        raise ValueError("Expected https or loopback http")
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    port = parts.port
    if port is not None and port != (443 if parts.scheme == "https" else 80):
        host = f"{host}:{port}"
    return f"{parts.scheme}://{host}"


def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _read(url, **options):
    with (
        httpx2.Client(timeout=5, follow_redirects=False, trust_env=False) as client,
        client.stream("POST" if "data" in options else "GET", url, **options) as response,
    ):
        if response.status_code != 200:
            raise LoginError("oidc_token_endpoint_rejected" if "data" in options else "oidc_provider_http_error")
        content = bytearray()
        for chunk in response.iter_bytes(chunk_size=16384):
            if len(content) + len(chunk) > MAX_RESPONSE:
                raise LoginError("oidc_provider_response_limit")
            content.extend(chunk)
        return response.headers.get("content-type", "").split(";")[0].lower(), bytes(content)


def _json(url, **options):
    _, content = _read(url, **options)
    value = json.loads(content)
    if not isinstance(value, dict):
        raise LoginError("oidc_token_response_invalid")
    return value


def discover(config):
    metadata = _json(config.issuer.rstrip("/") + "/.well-known/openid-configuration")
    if metadata.get("issuer") != config.issuer:
        raise ValueError("Discovery issuer mismatch")
    for field in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
        site = origin(metadata[field])
        if not site.startswith("https://") and site != origin(config.issuer):
            raise ValueError("Invalid OIDC endpoint")
    if (
        "code" not in metadata["response_types_supported"]
        or "S256" not in metadata.get("code_challenge_methods_supported", ["S256"])
        or "RS256" not in metadata["id_token_signing_alg_values_supported"]
    ):
        raise ValueError("Incompatible OIDC discovery")
    return metadata


def authorize(config, discovery, state, nonce, verifier):
    parameters = {
        "client_id": config.client_id,
        "redirect_uri": config.redirect,
        "response_type": "code",
        "scope": config.scopes,
        "state": state,
        "nonce": nonce,
        "code_challenge": b64(hashlib.sha256(verifier.encode()).digest()),
        "code_challenge_method": "S256",
    }
    if config.provider == "google-workspace":
        parameters["hd"] = config.workspace_domain
    endpoint = discovery["authorization_endpoint"]
    return endpoint + ("&" if "?" in endpoint else "?") + urlencode(parameters)


def _verify(config, discovery, tokens, nonce):
    token = tokens.get("id_token")
    if not isinstance(token, str):
        raise LoginError("oidc_token_response_invalid")
    header = jwt.get_unverified_header(token)
    kid = header.get("kid")
    if header["alg"] != "RS256" or (kid is not None and not isinstance(kid, str)):
        raise LoginError("oidc_signing_key_unavailable")
    keys = _json(discovery["jwks_uri"])["keys"]
    candidates = [
        k
        for k in keys
        if k.get("kty") == "RSA"
        and (kid is None or k.get("kid") == kid)
        and k.get("use", "sig") == "sig"
        and k.get("alg", "RS256") == "RS256"
        and "verify" in k.get("key_ops", ["verify"])
    ]
    if len(candidates) != 1:
        raise LoginError("oidc_signing_key_unavailable")
    public_key = jwt.PyJWK.from_dict(candidates[0], algorithm="RS256").key
    if public_key.key_size < 2048:
        raise LoginError("oidc_signing_key_unavailable")
    claims = jwt.decode(
        token,
        public_key,
        algorithms=["RS256"],
        issuer=config.issuer,
        audience=config.client_id,
        options={"require": ["iss", "aud", "sub", "exp", "iat", "nonce"]},
    )
    if not isinstance(claims["sub"], str) or not re.fullmatch(r"[\x20-\x7e]{1,255}", claims["sub"]):
        raise LoginError("oidc_token_claim_mismatch")
    if not secrets.compare_digest(claims["nonce"], nonce):
        raise LoginError("oidc_token_claim_mismatch")
    if ("azp" in claims or (isinstance(claims["aud"], list) and len(claims["aud"]) > 1)) and claims.get(
        "azp"
    ) != config.client_id:
        raise LoginError("oidc_token_claim_mismatch")
    if "at_hash" in claims:
        expected = b64(hashlib.sha256(tokens["access_token"].encode("ascii")).digest()[:16])
        if not secrets.compare_digest(expected, claims["at_hash"]):
            raise LoginError("oidc_token_claim_mismatch")
    return claims


def exchange(config, discovery, code, login):
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": config.redirect,
        "code_verifier": login["verifier"],
    }
    options = {}
    if config.provider == "google-workspace":
        data.update(client_id=config.client_id, client_secret=config.client_secret)
    else:
        options["auth"] = (quote_plus(config.client_id), quote_plus(config.client_secret))
    try:
        tokens = _json(discovery["token_endpoint"], data=data, **options)
        return _verify(config, discovery, tokens, login["nonce"])
    except httpx2.TimeoutException:
        raise LoginError("oidc_provider_timeout") from None
    except jwt.ExpiredSignatureError, jwt.ImmatureSignatureError, jwt.InvalidIssuedAtError:
        raise LoginError("oidc_token_timestamp_rejected") from None
    except jwt.InvalidSignatureError:
        raise LoginError("oidc_signature_invalid") from None
    except jwt.InvalidTokenError:
        raise LoginError("oidc_token_claim_mismatch") from None


def picture(config, url):
    if not isinstance(url, str):
        return None
    try:
        if origin(url) != origin(config.issuer):
            return None
        mime, data = _read(url)
        if mime in ("image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"):
            return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
    except PROVIDER_ERRORS:
        pass
    return None
