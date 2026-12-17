"""Small B2 Native API client for verifying accounts and private bucket destinations."""

import json
import re

import httpx2

from .b2_config import REGION, credentials, require, valid_bucket
from .b2_restic import B2Error


def _call(url, *, auth=None, token=None, body=None):
    try:
        # Keep server proxy settings, redirects and provider response bodies away
        # from credentials, application logs and browser responses.
        with (
            httpx2.Client(timeout=12, trust_env=False, follow_redirects=False) as client,
            client.stream(
                "POST" if body is not None else "GET",
                url,
                auth=auth,
                headers={"Authorization": token} if token else {},
                json=body,
            ) as response,
        ):
            if response.status_code in (401, 403):
                raise B2Error("b2.providerAuth")
            require(response.status_code == 200, "b2.provider")
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                require(len(data) <= 4 * 1024**2, "b2.provider")
            result = json.loads(data)
            require(isinstance(result, dict), "b2.provider")
            return result
    except httpx2.HTTPError, ValueError:
        raise B2Error("b2.provider") from None


class Provider:
    def __init__(self, key_id, key, expected_id=None, expected_region=None):
        data = _call(
            "https://api.backblazeb2.com/b2api/v4/b2_authorize_account",
            auth=credentials(key_id, key),
        )
        self.account_id = data.get("accountId")
        self.token = data.get("authorizationToken")
        require(isinstance(data.get("apiInfo"), dict), "b2.provider")
        api = data["apiInfo"].get("storageApi")
        require(isinstance(api, dict), "b2.provider")
        endpoint = api.get("apiUrl", "")
        s3 = re.fullmatch(r"https://s3\.([a-z0-9-]+)\.backblazeb2\.com", api.get("s3ApiUrl", ""))
        require(
            re.fullmatch(r"https://api[0-9]{3,6}\.backblazeb2\.com", endpoint)
            and s3
            and REGION.fullmatch(s3[1])
            and self.account_id
            and self.token,
            "b2.provider",
        )
        self.base = endpoint + "/b2api/v4/"
        self.region = s3[1]
        allowed = api.get("allowed") or {}
        self.restricted = sorted(
            {entry["name"] for entry in allowed.get("buckets") or [] if valid_bucket(entry.get("name"))}
        )
        require(not expected_id or self.account_id == expected_id, "b2.providerAuth")
        require(not expected_region or self.region == expected_region, "b2.providerAuth")

    def private_buckets(self, name=None):
        # A bucket-scoped key cannot call b2_list_buckets without a name.
        if not name and self.restricted:
            return [candidate for candidate in self.restricted if candidate in self.private_buckets(candidate)]
        body = {"accountId": self.account_id, "bucketTypes": ["allPrivate"]}
        if name:
            body["bucketName"] = name
        data = _call(self.base + "b2_list_buckets", token=self.token, body=body)
        return sorted(
            item["bucketName"]
            for item in data["buckets"]
            if item.get("bucketType") == "allPrivate"
            and item.get("accountId") == self.account_id
            and valid_bucket(item.get("bucketName"))
        )

    def verify(self, name):
        require(valid_bucket(name) and name in self.private_buckets(name), "b2.private")

    def create_private(self, name):
        require(valid_bucket(name))
        body = {"accountId": self.account_id, "bucketName": name, "bucketType": "allPrivate"}
        result = _call(self.base + "b2_create_bucket", token=self.token, body=body)
        require(all(result.get(key) == value for key, value in body.items()), "b2.provider")
