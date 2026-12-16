"""Finish WhatsApp Embedded Signup for one Torri bot (Tech Provider onboarding).

The business customer completes Meta's popup in the Torri app. The browser gets three
things back: a one-time ``code`` plus the customer's WhatsApp Business Account id
(``waba_id``) and business phone number id. Everything after that happens here, server
to server, because it needs Torri's app secret:

1. exchange the code for the customer's business token;
2. read the number with the new token -- this proves the token really controls the
   id the browser sent, before anything on Meta's side changes;
3. subscribe Torri's app to the customer's WABA, so their messages reach Torri's one
   shared webhook (``/channel-webhooks/whatsapp-cloud``);
4. register the number for Cloud API with a fresh two-step PIN;
5. save it as this bot's encrypted Cloud ``ChannelConnection``. The shared webhook
   routes each message by phone number id, so the number can only ever reach this bot.

Errors carry the failed step and Meta's safe detail -- never the code, token or PIN.
"""

from __future__ import annotations

import re
import secrets
from datetime import datetime
from typing import TYPE_CHECKING, Any

import httpx
import structlog
from sqlalchemy import select

from src.channels.whatsapp.transport import WhatsAppCredential
from src.core.config import get_whatsapp_cloud_settings
from src.core.crypto import decrypt_credential, encrypt_credential
from src.models.channel import ChannelConnection

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

log = structlog.get_logger(__name__)

_META_ID = re.compile(r"^\d{5,25}$")


class EmbeddedSignupError(Exception):
    """A signup step failed. ``message`` is safe to show the business owner."""

    def __init__(
        self,
        step: str,
        message: str,
        *,
        status_code: int = 424,
        meta_subcode: int | None = None,
        meta_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.step = step
        self.message = message
        self.status_code = status_code
        # Meta's error code / error_subcode, when Meta refused the call.
        self.meta_subcode = meta_subcode
        self.meta_code = meta_code

    @property
    def wrong_redirect_uri(self) -> bool:
        """Meta refused this redirect_uri form, not the code itself: try the next form."""
        return self.meta_subcode == _REDIRECT_MISMATCH or self.meta_code == _REDIRECT_NOT_ALLOWED


# Meta: "redirect_uri is identical to the one you used in the OAuth dialog request".
_REDIRECT_MISMATCH = 36008
# Meta: "Can't load URL ... not included in the app's domains" -- with Strict Mode on, any
# redirect_uri that is not exactly one of the app's Valid OAuth redirect URIs.
_REDIRECT_NOT_ALLOWED = 191


def _meta_error_field(response: httpx.Response, field: str) -> int | None:
    try:
        error = (response.json() or {}).get("error") or {}
        return int(error.get(field)) if error.get(field) is not None else None
    except (ValueError, TypeError, AttributeError):
        return None


def _check_id(name: str, value: str) -> str:
    value = (value or "").strip()
    if not _META_ID.match(value):
        raise EmbeddedSignupError("input", f"{name} is not a valid Meta id", status_code=422)
    return value


def _meta_detail(response: httpx.Response) -> str:
    """Meta's human-readable error, without anything that could echo a secret."""
    try:
        error = (response.json() or {}).get("error") or {}
    except ValueError:
        return ""
    if not isinstance(error, dict):
        return ""
    parts = [str(error.get("error_user_msg") or error.get("message") or "")[:300]]
    if error.get("code"):
        parts.append(f"code {error['code']}")
    return " - ".join(p for p in parts if p)


class _Graph:
    def __init__(self, client: httpx.AsyncClient | None) -> None:
        settings = get_whatsapp_cloud_settings()
        self._base = f"{settings.GRAPH_BASE_URL.rstrip('/')}/{settings.GRAPH_API_VERSION}"
        self._timeout = settings.REQUEST_TIMEOUT_SECONDS
        self._client = client

    async def call(
        self,
        step: str,
        method: str,
        path: str,
        *,
        token: str = "",
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        url = f"{self._base}{path}"
        try:
            if self._client is not None:
                response = await self._client.request(
                    method, url, params=params, json=json, headers=headers, timeout=self._timeout
                )
            else:
                async with httpx.AsyncClient(timeout=self._timeout) as client:
                    response = await client.request(
                        method, url, params=params, json=json, headers=headers
                    )
        except httpx.HTTPError as exc:
            log.warning("embedded_signup_unreachable", step=step)
            raise EmbeddedSignupError(step, "Meta could not be reached. Please try again.") from exc
        if response.status_code >= 400:
            detail = _meta_detail(response)
            log.warning("embedded_signup_meta_error", step=step, status=response.status_code, detail=detail)
            raise EmbeddedSignupError(
                step,
                f"Meta rejected the {step.replace('_', ' ')} step" + (f": {detail}" if detail else "."),
                meta_subcode=_meta_error_field(response, "error_subcode"),
                meta_code=_meta_error_field(response, "code"),
            )
        try:
            body = response.json()
        except ValueError:
            body = {}
        return body if isinstance(body, dict) else {}


async def _number_owner(
    session: AsyncSession, domain: str, phone_number_id: str
) -> ChannelConnection | None:
    """The existing row for this number; refuse if another live bot already uses it."""
    owner = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.provider_account_id == phone_number_id,
            )
        )
    ).scalar_one_or_none()
    if owner is not None and owner.domain != domain and owner.status != "disconnected":
        raise EmbeddedSignupError(
            "input", "This WhatsApp number is already connected to another Torri assistant.",
            status_code=409,
        )
    return owner


async def _wabas_of_businesses(graph: _Graph, token: str, businesses: list[str]) -> list[str]:
    """WABAs the customer's token can see in the businesses it was granted."""
    found: list[str] = []
    for biz in businesses:
        if not _META_ID.match(biz):
            continue
        for edge in ("owned_whatsapp_business_accounts", "client_whatsapp_business_accounts"):
            try:
                body = await graph.call(
                    "account_lookup", "GET", f"/{biz}/{edge}", token=token, params={"fields": "id"}
                )
            except EmbeddedSignupError:
                continue  # an edge the token cannot read is not fatal; try the next
            ids = [str(w["id"]) for w in body.get("data") or [] if w.get("id")]
            log.info("embedded_signup_business_wabas", business_id=biz, edge=edge, waba_ids=ids)
            found += [i for i in ids if i not in found]
    return found


async def _token_businesses(graph: _Graph, token: str) -> list[str]:
    """Businesses the customer's token can see, when debug_token names none."""
    try:
        body = await graph.call("account_lookup", "GET", "/me/businesses", token=token, params={"fields": "id"})
    except EmbeddedSignupError:
        return []
    ids = [str(b["id"]) for b in body.get("data") or [] if b.get("id")]
    log.info("embedded_signup_token_businesses", business_ids=ids)
    return ids


async def _exchange_code(
    graph: _Graph, settings: Any, code: str, page_url: str, redirect_uri: str = ""
) -> str:
    """Swap the signup code for the customer's token.

    A code from the JavaScript SDK popup is tied to a redirect_uri the SDK chose and never
    tells us (no redirect_uri, an empty one, or the page that opened the popup). Meta says
    which by refusing with error_subcode 36008, so try the known forms in order and stop
    at the first success or at any other refusal.
    """
    candidates: list[str | None] = []
    redirect_uri = (redirect_uri or "").strip()
    if redirect_uri.startswith("https://") and len(redirect_uri) <= 2048:
        # Our own OAuth dialog sent this exact redirect_uri: Meta requires the same one.
        candidates.append(redirect_uri)
    candidates += [None, ""]
    page_url = (page_url or "").split("#", 1)[0].strip()
    if page_url.startswith(("https://", "http://")) and len(page_url) <= 2048:
        parsed = httpx.URL(page_url)
        candidates += [page_url, page_url.split("?", 1)[0], f"{parsed.scheme}://{parsed.netloc.decode()}/"]
    seen: set[str | None] = set()
    last: EmbeddedSignupError | None = None
    for redirect in candidates:
        if redirect in seen:
            continue
        seen.add(redirect)
        params = {"client_id": settings.APP_ID, "client_secret": settings.APP_SECRET, "code": code}
        if redirect is not None:
            params["redirect_uri"] = redirect
        try:
            body = await graph.call("token_exchange", "GET", "/oauth/access_token", params=params)
        except EmbeddedSignupError as exc:
            if not exc.wrong_redirect_uri:
                raise
            last = exc
            continue
        token = str(body.get("access_token") or "")
        if not token:
            raise EmbeddedSignupError("token_exchange", "Meta returned no access token.")
        form = "none" if redirect is None else ("empty" if redirect == "" else redirect)
        log.info("embedded_signup_token_exchanged", redirect_uri_form=form)
        return token
    if last is None:  # unreachable: candidates is never empty
        raise EmbeddedSignupError("token_exchange", "Meta returned no access token.")
    raise last


async def _discover_ids(
    graph: _Graph, settings: Any, token: str, *, waba_id: str, phone_number_id: str
) -> tuple[str, str]:
    """Find the WABA and number this signup granted, from Meta itself.

    ``debug_token`` lists the WhatsApp Business Accounts the customer shared with Torri's
    app in this signup (granular scopes). Only those accounts are considered, so a
    browser-supplied id can never point at an account the customer did not share.
    """
    debug = await graph.call(
        "account_lookup",
        "GET",
        "/debug_token",
        token=f"{settings.APP_ID}|{settings.APP_SECRET}",
        params={"input_token": token},
    )
    data = debug.get("data") or {}
    granted: list[str] = []
    businesses: list[str] = []
    for scope in data.get("granular_scopes") or []:
        name = scope.get("scope")
        targets = [str(t) for t in scope.get("target_ids") or []]
        if name in ("whatsapp_business_management", "whatsapp_business_messaging"):
            granted += [t for t in targets if t not in granted]
        elif name == "business_management":
            businesses += [t for t in targets if t not in businesses]
    scopes = [str(s) for s in data.get("scopes") or []]
    # Ids and scope names only (never the token) -- needed to support failed signups.
    log.info(
        "embedded_signup_token_grants",
        scopes=scopes,
        granular={str(s.get("scope")): [str(t) for t in s.get("target_ids") or []]
                  for s in data.get("granular_scopes") or []},
        token_type=data.get("type"),
    )
    if not granted and "whatsapp_business_management" in scopes:
        # Since ~mid 2026 Meta often leaves the WABA ids out of granular_scopes for
        # Embedded Signup tokens. Ask the shared business(es) which WABAs this token sees.
        if not businesses:
            businesses = await _token_businesses(graph, token)
        granted = await _wabas_of_businesses(graph, token, businesses)
    if waba_id:
        if waba_id not in granted:
            raise EmbeddedSignupError(
                "account_lookup", "That WhatsApp account was not shared with Torri in this signup.",
                status_code=403,
            )
    elif len(granted) == 1:
        waba_id = granted[0]
    elif not granted:
        raise EmbeddedSignupError(
            "account_lookup",
            "Meta didn't share a WhatsApp Business account with Torri. Run the setup again and "
            "finish all steps.",
            status_code=422,
        )
    else:
        raise EmbeddedSignupError(
            "account_lookup",
            "More than one WhatsApp Business account was shared. Run the setup again and pick one.",
            status_code=422,
        )

    numbers = await graph.call(
        "number_lookup",
        "GET",
        f"/{waba_id}/phone_numbers",
        token=token,
        params={"fields": "id,display_phone_number,verified_name"},
    )
    ids = [str(n.get("id")) for n in numbers.get("data") or [] if n.get("id")]
    if phone_number_id:
        if phone_number_id not in ids:
            raise EmbeddedSignupError(
                "number_lookup", "That number is not in the shared WhatsApp account.", status_code=403
            )
    elif len(ids) == 1:
        phone_number_id = ids[0]
    elif not ids:
        raise EmbeddedSignupError(
            "number_lookup",
            "The WhatsApp account has no phone number yet. Run the setup again and add a number.",
            status_code=422,
        )
    else:
        raise EmbeddedSignupError(
            "number_lookup",
            "This WhatsApp account has more than one number. Run the setup again and pick one.",
            status_code=422,
        )
    log.info("embedded_signup_ids_from_token", waba_id=waba_id, phone_number_id=phone_number_id)
    return _check_id("waba_id", waba_id), _check_id("phone_number_id", phone_number_id)


async def complete_signup(
    session: AsyncSession,
    *,
    domain: str,
    code: str,
    waba_id: str,
    phone_number_id: str,
    business_id: str = "",
    page_url: str = "",
    redirect_uri: str = "",
    actor_id: str = "torri-app",
    client: httpx.AsyncClient | None = None,
) -> ChannelConnection:
    """Run steps 1-5 and return the saved, enabled connection (caller commits)."""
    settings = get_whatsapp_cloud_settings()
    if not settings.APP_ID or not settings.APP_SECRET:
        raise EmbeddedSignupError(
            "config", "WhatsApp signup is not configured on the server yet.", status_code=503
        )
    code = (code or "").strip()
    if not code or len(code) > 2048:
        raise EmbeddedSignupError("input", "the signup code is missing", status_code=422)
    waba_id = _check_id("waba_id", waba_id) if waba_id else ""
    phone_number_id = _check_id("phone_number_id", phone_number_id) if phone_number_id else ""
    business_id = _check_id("business_id", business_id) if business_id else ""

    # The number must not already serve a different bot -- check before touching Meta.
    owner = await _number_owner(session, domain, phone_number_id) if phone_number_id else None

    graph = _Graph(client)
    token = await _exchange_code(graph, settings, code, page_url, redirect_uri)

    ids_from = "browser"
    if not waba_id or not phone_number_id:
        # Meta's popup did not hand the ids to the page. Ask Meta which WhatsApp account
        # this signup actually granted, and use its number if that is unambiguous.
        waba_id, phone_number_id = await _discover_ids(
            graph, settings, token, waba_id=waba_id, phone_number_id=phone_number_id
        )
        owner = await _number_owner(session, domain, phone_number_id)
        ids_from = "token"

    # Read the number first: proves this token controls the id the browser sent before
    # we change anything on Meta's side.
    number = await graph.call(
        "number_lookup",
        "GET",
        f"/{phone_number_id}",
        token=token,
        params={"fields": "display_phone_number,verified_name,quality_rating,code_verification_status"},
    )

    await graph.call("webhook_subscription", "POST", f"/{waba_id}/subscribed_apps", token=token)

    pin = f"{secrets.randbelow(10**6):06d}"
    await graph.call(
        "number_registration",
        "POST",
        f"/{phone_number_id}/register",
        token=token,
        json={"messaging_product": "whatsapp", "pin": pin},
    )

    identity = {
        "transport": "cloud",
        "waba_id": waba_id,
        "business_id": business_id,
        "phone": str(number.get("display_phone_number") or ""),
        "verified_name": str(number.get("verified_name") or ""),
        "quality_rating": str(number.get("quality_rating") or ""),
        "onboarded_via": "embedded_signup",
        "ids_from": ids_from,
    }
    credential = WhatsAppCredential(
        transport="cloud", phone_number_id=phone_number_id, access_token=token, pin=pin
    ).to_token()

    # One WhatsApp number per bot: retire any other live WhatsApp connection of this bot.
    others = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.domain == domain,
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.status != "disconnected",
            )
        )
    ).scalars()
    for other in others:
        if other.provider_account_id != phone_number_id:
            other.enabled = False
            other.status = "disconnected"
            other.provider_account_id = None
            other.last_error = "Replaced by a new WhatsApp number connected through Meta."

    connection = owner
    if connection is None:
        connection = ChannelConnection(
            domain=domain,
            provider="whatsapp",
            webhook_secret_encrypted=encrypt_credential(secrets.token_urlsafe(32)),
            created_by=actor_id,
        )
        session.add(connection)
    connection.domain = domain
    connection.display_name = identity["verified_name"] or identity["phone"] or "WhatsApp"
    connection.credential_encrypted = encrypt_credential(credential)
    connection.provider_identity = identity
    connection.provider_account_id = phone_number_id
    connection.enabled = True
    connection.draft_enabled = True
    connection.status = "connected"
    connection.last_verified_at = datetime.utcnow()
    connection.last_error = ""
    await session.flush()
    log.info(
        "embedded_signup_connected",
        domain=domain,
        connection_id=connection.id,
        phone_number_id=phone_number_id,
        waba_id=waba_id,
    )
    return connection


async def disconnect(
    session: AsyncSession, *, domain: str, client: httpx.AsyncClient | None = None
) -> bool:
    """Stop this bot answering on its Cloud number (caller commits).

    Torri's app is unsubscribed from the customer's WABA on a best-effort basis; the
    connection is retired either way, so routing stops immediately.
    """
    rows = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.domain == domain,
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.status != "disconnected",
            )
        )
    ).scalars().all()
    graph = _Graph(client)
    for row in rows:
        waba_id = str((row.provider_identity or {}).get("waba_id") or "")
        try:
            credential = WhatsAppCredential.from_token(decrypt_credential(row.credential_encrypted))
        except Exception:  # an unreadable credential must not block disconnect
            credential = WhatsAppCredential()
        if waba_id and credential.transport == "cloud" and credential.access_token:
            try:
                await graph.call(
                    "unsubscribe", "DELETE", f"/{waba_id}/subscribed_apps", token=credential.access_token
                )
            except EmbeddedSignupError:
                log.warning("embedded_signup_unsubscribe_failed", domain=domain, connection_id=row.id)
        row.enabled = False
        row.draft_enabled = False
        row.status = "disconnected"
        row.provider_account_id = None
        row.credential_encrypted = encrypt_credential("")
        row.last_error = ""
    return bool(rows)


def describe(connection: ChannelConnection | None) -> dict[str, Any]:
    """What the Torri app may show the owner -- no secrets."""
    if connection is None:
        return {"connected": False}
    identity = connection.provider_identity or {}
    return {
        "connected": connection.enabled and connection.status == "connected",
        "status": connection.status,
        "transport": identity.get("transport", ""),
        "phone": identity.get("phone", ""),
        "verified_name": identity.get("verified_name", ""),
        "quality_rating": identity.get("quality_rating", ""),
        "waba_id": identity.get("waba_id", ""),
        "onboarded_via": identity.get("onboarded_via", ""),
        "connected_at": connection.last_verified_at,
        "last_error": connection.last_error,
    }
