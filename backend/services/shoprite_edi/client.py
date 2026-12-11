"""Client for the Shoprite Supplier B2B REST API (VendorOrder / VendorClaim).

Ported from the tested prototype (C:\\Dev\\shoprite-edi\\shoprite_client.py).
Per "REST Web Services Technical Implementation Guide" v9.5 (Sept 2026) the
API sits behind a Layer 7 gateway; every request carries three headers:
    Authorization: Basic base64(username:password)
    ContractID:    aa659aa2-4175-471f-8c82-59ca416723cf   (same for all suppliers)
    UIUser:        <username>
Credentials are NEVER sent in the URL.

Safety rules (they matter: a wrong login can lock the account):
  * Any login-type failure (HTTP 401/403, or Shoprite codes
    301/302/303/308/312) raises LoginError at once and sets the login block
    (a DB row in the app, see inbox.DbLoginBlock). Every later call is refused
    before it touches the network until an admin clears the block.
  * No automatic retries, ever. Redirects are never followed (the auth header
    must not be replayed to another host). Long timeout.
  * The password and the Basic token are never logged, returned or shown:
    every message is redacted.
  * PROD is refused unless allow_prod=True (SHOPRITE_ALLOW_PROD=1).
"""
from __future__ import annotations

import base64
import os
import re
from typing import Optional, Protocol
from urllib.parse import quote, quote_plus

# httpx (already a backend dependency) instead of the prototype's requests:
# same calls, and it never follows redirects unless told to.
import httpx

BASE_URLS = {
    "QA": "https://externalservicesqa.shopriteholdings.co.za/b2bservice/",
    "PROD": "https://externalservices.shopriteholdings.co.za/b2bservice/",
}
DEFAULT_CONTRACT_ID = "aa659aa2-4175-471f-8c82-59ca416723cf"

LOGIN_ERROR_CODES = {
    301: "user account is LOCKED (too many wrong logins) - contact b2bhelpline@shoprite.co.za",
    302: "user account is CLOSED/inactive - reactivate it on the Supplier Portal",
    303: "password has EXPIRED - change it on the Supplier Portal, then update backend/.env",
    308: "username or password is INVALID - fix backend/.env (wrong logins lock the account!)",
    312: "password age could not be reset - contact the help desk",
}
HTTP_LOGIN_ERRORS = {
    401: "gateway rejected the login (HTTP 401) - check the username/password in backend/.env "
         "(wrong logins lock the account!)",
    403: "gateway refused access (HTTP 403) - check the account's permissions / ContractID",
}
NO_DATA_CODE = 305     # no new orders/claims - not an error
NOTHING_UPDATED = 311  # ack/reset changed nothing

TIMEOUT_SECONDS = 300  # the guide recommends a generous timeout


class ShopriteError(Exception):
    """Any API-level failure. .code is the Shoprite numeric code if one was found."""

    def __init__(self, message: str, code: Optional[int] = None, raw: Optional[str] = None):
        super().__init__(message)
        self.code = code
        self.raw = raw


class LoginError(ShopriteError):
    """Credential / account problem. Never retried."""


class ProdBlockedError(ShopriteError):
    pass


class LoginBlock(Protocol):
    """Where the login block lives (a DB row in the app, memory in tests)."""

    def reason(self) -> Optional[str]:
        """Why calls are blocked, or None when they aren't."""

    def set(self, reason: str) -> None:
        """Block every further call (a login error just happened)."""


class MemoryLoginBlock:
    def __init__(self) -> None:
        self._reason: Optional[str] = None

    def reason(self) -> Optional[str]:
        return self._reason

    def set(self, reason: str) -> None:
        self._reason = reason


class Config:
    """Settings from the environment (backend/.env, loaded by config.py)."""

    def __init__(self, env: Optional[str] = None) -> None:
        self.env = (env or os.getenv("SHOPRITE_ENV") or "QA").strip().upper()
        if self.env not in BASE_URLS:
            raise ShopriteError(f"SHOPRITE_ENV must be QA or PROD, got {self.env!r}")
        self.username = (os.getenv("SHOPRITE_USERNAME") or "").strip()
        self._password = (os.getenv("SHOPRITE_PASSWORD") or "").strip()
        self.contract_id = (os.getenv("SHOPRITE_CONTRACT_ID") or "").strip() or DEFAULT_CONTRACT_ID
        if not self.username or not self._password:
            raise ShopriteError(
                "SHOPRITE_USERNAME / SHOPRITE_PASSWORD are not set in backend/.env"
            )

    @property
    def base_url(self) -> str:
        return BASE_URLS[self.env]

    def basic_token(self) -> str:
        raw = f"{self.username}:{self._password}".encode("utf-8")
        return base64.b64encode(raw).decode("ascii")

    def __repr__(self) -> str:  # never expose the password
        return f"Config(env={self.env}, username={self.username!r}, password=***)"


class ShopriteClient:
    def __init__(self, config: Config, block: LoginBlock, allow_prod: bool = False):
        self.config = config
        self.block = block
        self.allow_prod = allow_prod
        self.last_text: Optional[str] = None
        # trust_env=False: no proxy settings / .netrc from the environment;
        # the call goes exactly as configured here.
        self.session = httpx.Client(
            headers={
                "Accept": "application/json",
                "Authorization": "Basic " + self.config.basic_token(),
                "ContractID": self.config.contract_id,
                "UIUser": self.config.username,
            },
            timeout=TIMEOUT_SECONDS,
            follow_redirects=False,
            trust_env=False,
        )

    def __repr__(self) -> str:
        return f"ShopriteClient({self.config!r})"

    def close(self) -> None:
        self.session.close()

    # ---------------------------------------------------------------- orders
    def get_new_orders(self) -> Optional[dict]:
        """GET api/VendorOrder. The order message dict, or None on 305 (no new orders)."""
        return self._request("GET", "api/VendorOrder", {}, body=None)

    def acknowledge_orders(self, order_numbers) -> object:
        return self._put_action("api/VendorOrder", "A", order_numbers)

    def reset_orders(self, order_numbers) -> object:
        return self._put_action("api/VendorOrder", "R", order_numbers)

    # ---------------------------------------------------------------- claims
    # Not used by the app yet (orders only in the first version).
    def get_new_claims(self) -> Optional[dict]:
        return self._request("GET", "api/VendorClaim", {}, body=None)

    def acknowledge_claims(self, claim_numbers) -> object:
        return self._put_action("api/VendorClaim", "A", claim_numbers)

    def reset_claims(self, claim_numbers) -> object:
        return self._put_action("api/VendorClaim", "R", claim_numbers)

    # -------------------------------------------------------------- internals
    def _put_action(self, path: str, action: str, numbers):
        nums = _to_int_list(numbers)
        if not nums:
            raise ShopriteError("No document numbers given - refusing to send an empty update")
        return self._request("PUT", path, {"action": action}, body=nums)

    def _request(self, method: str, path: str, params: dict, body):
        blocked = self.block.reason()
        if blocked:
            raise LoginError(
                "Shoprite calls are blocked because an earlier call hit a login error: "
                f"{blocked}. Fix the account / backend/.env first, then an admin clears "
                "the block on the Import Order screen."
            )
        if self.config.env == "PROD" and not self.allow_prod:
            raise ProdBlockedError(
                f"Refusing {method} against Shoprite PROD (SHOPRITE_ALLOW_PROD is off). "
                "No request was sent."
            )

        url = self.config.base_url + path
        try:
            # Never follow redirects (the auth header must not be replayed to
            # another host). No retries.
            resp = self.session.request(method, url, params=params or None, json=body,
                                        timeout=TIMEOUT_SECONDS, follow_redirects=False)
        except httpx.HTTPError as exc:
            raise ShopriteError(
                f"Network error on {method} {path}: {self._redact(str(exc))}"
            ) from None

        ok = 200 <= resp.status_code < 300
        text = self._redact(resp.text or "")
        # The body as received (stored raw by the caller: _tb_SOEdiBatch).
        self.last_text = text

        if resp.status_code in HTTP_LOGIN_ERRORS:
            reason = f"HTTP {resp.status_code}: {HTTP_LOGIN_ERRORS[resp.status_code]}"
            self.block.set(reason)
            raise LoginError(
                f"STOPPED - {reason}. Response: {text[:200]!r}. No retry was attempted; "
                "further calls are blocked until an admin clears the block.",
                code=resp.status_code, raw=text,
            )
        # Any HTTP 3xx is a redirect (with or without a Location header): it is
        # never followed, and its body is never read for a Shoprite code (a
        # "302 Found" page must not look like code 302, "account closed").
        if resp.is_redirect or 300 <= resp.status_code < 400:
            raise ShopriteError(
                f"Unexpected redirect (HTTP {resp.status_code}) on {method} {path}; not followed.",
                code=resp.status_code,
            )

        try:
            data = resp.json()
        except ValueError:
            data = None

        if ok and isinstance(data, dict) and _has_documents(data):
            return data

        code = _extract_code(data if data is not None else text)
        if code in LOGIN_ERROR_CODES:
            reason = f"Shoprite error {code}: {LOGIN_ERROR_CODES[code]}"
            self.block.set(reason)
            raise LoginError(
                f"STOPPED - {reason}. No retry was attempted; further calls are blocked "
                "until an admin clears the block.",
                code=code, raw=text,
            )
        if code == NO_DATA_CODE and method == "GET":
            return None
        if ok and method != "GET" and code != NOTHING_UPDATED:
            return data if data is not None else text  # e.g. "Number of Orders Acknowledged: 2"
        if ok and method == "GET" and isinstance(data, dict) and code is None:
            return data  # valid but empty document; the caller decides
        raise ShopriteError(
            f"Shoprite {method} {path} failed (HTTP {resp.status_code}, code {code}): {text[:500]}",
            code=code, raw=text,
        )

    def _redact(self, s: str) -> str:
        pw = self.config._password
        secrets = {self.config.basic_token()}
        if pw:
            secrets |= {pw, quote(pw, safe=""), quote_plus(pw)}
        for x in secrets:
            if x:
                s = s.replace(x, "***")
        return re.sub(r"(password=)[^&\s'\"]*", r"\1***", s, flags=re.I)


_DOC_KEYS = ("orderField", "order", "Order", "claimsNotificationField", "claimsNotification",
             "ClaimsNotification")


def _has_documents(data: dict) -> bool:
    return any(data.get(k) for k in _DOC_KEYS)


def _extract_code(payload) -> Optional[int]:
    """Find a Shoprite 3xx fault code in an error/status payload (string, int, or dict)."""
    if isinstance(payload, bool):
        return None
    if isinstance(payload, int):
        return payload if 300 <= payload <= 399 else None
    if isinstance(payload, dict):
        for key in ("Code", "code", "ErrorCode", "Message", "message", "ExceptionMessage",
                    "MessageDetail"):
            if key in payload:
                found = _extract_code(payload[key])
                if found:
                    return found
        return None
    if isinstance(payload, str):
        m = re.search(r"(?<!\d)(3\d\d)(?!\d)", payload)
        return int(m.group(1)) if m else None
    return None


def _to_int_list(numbers) -> list:
    if isinstance(numbers, (str, int)):
        numbers = [numbers]
    out = []
    for n in numbers:
        s = str(n).strip()
        if not s.isdigit():
            raise ShopriteError(f"Document number {n!r} is not numeric")
        out.append(int(s))
    return out
