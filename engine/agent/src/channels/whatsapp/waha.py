"""WAHA transport: WhatsApp over a QR-paired session.

WAHA is reached only across the internal Compose network. Its API key can send
messages as every paired customer number, so the gateway is never published and
the browser never talks to it directly.

Interactive surfaces on the unofficial path are fragile by WAHA's own
documentation: sendButtons is deprecated outright and list messages "may stop
working at any time". Polls are the one interactive primitive supported on every
engine in both directions, so a decision is asked as a poll and the caller keeps
a text fallback.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import re
import time
from typing import Any

import httpx
import structlog

from src.channels.whatsapp.transport import (
    InboundChoice,
    InboundMessage,
    PairingChallenge,
    WhatsAppCredential,
    WhatsAppIdentity,
    WhatsAppTransportError,
)

_GROUP_SUFFIX = "@g.us"
_LID_SUFFIX = "@lid"
_STATUS_BROADCAST = "status@broadcast"
_LID_CACHE_TTL_SECONDS = 24 * 60 * 60

log = structlog.get_logger(__name__)
_lid_cache: dict[str, tuple[str, float]] = {}

_MEDIA_KINDS = {
    "image": "photos",
    "video": "videos",
    "audio": "audio messages",
    "ptt": "voice notes",
    "document": "files",
    "sticker": "stickers",
    "location": "locations",
    "vcard": "contacts",
    "contact_card": "contacts",
}

# WAHA session lifecycle, mapped onto the channel status vocabulary already
# used by Telegram so Studio needs no provider-specific rendering.
_STATUS_MAP = {
    "STOPPED": "disconnected",
    "STARTING": "pairing",
    "SCAN_QR_CODE": "pairing",
    "PASSKEY_REQUIRED": "pairing",
    "PASSKEY_CONFIRMATION_REQUIRED": "pairing",
    "WORKING": "verified",
    "FAILED": "attention",
}


class WahaTransport:
    """Drive one shared WAHA gateway that hosts a session per domain."""

    name = "waha"
    requires_pairing = True
    # Buttons are deprecated upstream; polls carry decisions instead.
    supports_buttons = False
    supports_polls = True
    supports_typing = True

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        engine: str = "NOWEB",
        timeout_seconds: float = 20.0,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._engine = engine
        self._timeout = timeout_seconds

    # ---------------------------------------------------------------- session

    async def ensure_session(
        self, credential: WhatsAppCredential, *, webhook_url: str, webhook_secret: str
    ) -> WhatsAppIdentity:
        """Create the session if absent, then make sure it is running.

        Both calls are idempotent: publishing a domain re-asserts the webhook
        configuration without disturbing an already-paired session.
        """
        config = {
            "noweb": {
                "store": {
                    "enabled": True,
                    "fullSync": True,
                }
            },
            "webhooks": [
                {
                    "url": webhook_url,
                    "events": ["message", "session.status", "poll.vote", "poll.vote.failed"],
                    "hmac": {"key": webhook_secret},
                    "retries": {"policy": "constant", "delaySeconds": 2, "attempts": 15},
                }
            ],
        }
        existing = await self._request(
            "GET", f"/api/sessions/{credential.session}", allow_missing=True
        )
        if existing is None:
            await self._request(
                "POST",
                "/api/sessions",
                json={"name": credential.session, "config": config},
            )
        else:
            await self._request(
                "PUT",
                f"/api/sessions/{credential.session}",
                json={"config": config},
            )

        status = str((existing or {}).get("status") or "")
        if status not in {"WORKING", "STARTING", "SCAN_QR_CODE"}:
            # A stopped or failed session needs an explicit start; starting an
            # already-running one is rejected, which is not an error here.
            await self._request(
                "POST", f"/api/sessions/{credential.session}/start", allow_conflict=True
            )
        return await self.describe(credential)

    async def pairing_challenge(self, credential: WhatsAppCredential) -> PairingChallenge:
        """Return the current QR, or report that pairing already finished.

        The session is checked first so pairing completes even when WAHA cannot
        reach our webhook — the usual case on a laptop behind NAT.
        """
        identity = await self.describe(credential)
        if identity.status == "verified":
            return PairingChallenge(status="connected")
        if identity.status in {"disconnected", "attention"}:
            return PairingChallenge(status=identity.status)

        # A newly-created WAHA session commonly spends a few seconds in
        # STARTING before the QR endpoint is populated. Returning immediately
        # leaves Studio with a permanent "preparing" placeholder because the
        # browser only requests one challenge on page load. Poll briefly at the
        # transport boundary instead.
        for attempt in range(10):
            payload = await self._request(
                "GET",
                f"/api/{credential.session}/auth/qr",
                params={"format": "image"},
                expect="base64",
                allow_missing=True,
            )
            if payload and payload.get("data"):
                return PairingChallenge(
                    status="pairing",
                    qr_png_base64=str(payload["data"]),
                    expires_in_seconds=20,
                )
            if attempt < 9:
                await asyncio.sleep(1)
        return PairingChallenge(status="pairing")

    async def request_pairing_code(
        self, credential: WhatsAppCredential, phone: str
    ) -> PairingChallenge:
        """Link by typed code. WAHA advises always keeping QR as the fallback."""
        digits = re.sub(r"\D", "", phone or "")
        if not digits:
            raise WhatsAppTransportError("Enter the phone number in international format.")
        payload = await self._request(
            "POST",
            f"/api/{credential.session}/auth/request-code",
            json={"phoneNumber": digits},
        )
        return PairingChallenge(
            status="pairing", pairing_code=str((payload or {}).get("code") or "")
        )

    async def describe(self, credential: WhatsAppCredential) -> WhatsAppIdentity:
        payload = await self._request(
            "GET", f"/api/sessions/{credential.session}", allow_missing=True
        )
        if payload is None:
            return WhatsAppIdentity(status="pending")
        return _identity_from_session(payload)

    async def teardown(self, credential: WhatsAppCredential, *, logout: bool) -> None:
        """Stop the session, optionally unlinking the phone.

        Called before the stored credential is cleared, otherwise the session
        name is lost and a live session stays paired to a customer's phone with
        nothing left to address it by.
        """
        if logout:
            await self._request(
                "POST",
                "/api/sessions/logout",
                json={"name": credential.session},
                allow_missing=True,
            )
            await self._request("DELETE", f"/api/sessions/{credential.session}", allow_missing=True)
            return
        await self._request("POST", f"/api/sessions/{credential.session}/stop", allow_missing=True)

    # ---------------------------------------------------------------- sending

    async def send_text(
        self, credential: WhatsAppCredential, chat_id: str, text: str, *, reply_to: str = ""
    ) -> str:
        body: dict[str, Any] = {
            "session": credential.session,
            "chatId": chat_id,
            "text": text,
        }
        if reply_to:
            body["reply_to"] = reply_to
        payload = await self._request("POST", "/api/sendText", json=body)
        return str((payload or {}).get("id") or "")

    async def send_choice(
        self,
        credential: WhatsAppCredential,
        chat_id: str,
        question: str,
        options: list[str],
        *,
        reply_to: str = "",
    ) -> str:
        """Ask a decision as a poll, the only reliable tappable surface here."""
        body: dict[str, Any] = {
            "session": credential.session,
            "chatId": chat_id,
            "poll": {
                "name": question[:255],
                "options": [option[:100] for option in options],
                "multipleAnswers": False,
            },
        }
        if reply_to:
            body["reply_to"] = reply_to
        payload = await self._request("POST", "/api/sendPoll", json=body)
        return str((payload or {}).get("id") or "")

    async def set_typing(self, credential: WhatsAppCredential, chat_id: str, *, on: bool) -> None:
        endpoint = "/api/startTyping" if on else "/api/stopTyping"
        await self._request(
            "POST",
            endpoint,
            json={"session": credential.session, "chatId": chat_id},
            allow_missing=True,
        )

    async def react(
        self, credential: WhatsAppCredential, chat_id: str, message_id: str, emoji: str
    ) -> None:
        await self._request(
            "PUT",
            "/api/reaction",
            json={
                "session": credential.session,
                "chatId": chat_id,
                "messageId": message_id,
                "reaction": emoji,
            },
            allow_missing=True,
        )

    # --------------------------------------------------------------- inbound

    async def resolve_linked_id(self, credential: WhatsAppCredential, chat_id: str) -> str | None:
        """Map a WhatsApp Linked ID to the canonical @c.us address when WAHA can."""
        if not is_linked_id(chat_id):
            return chat_id if chat_id.endswith("@c.us") else None

        cache_key = f"{credential.session}:{chat_id.lower()}"
        cached = _lid_cache.get(cache_key)
        if cached is not None and time.monotonic() - cached[1] < _LID_CACHE_TTL_SECONDS:
            return cached[0]

        lid = chat_id.split("@", 1)[0]
        wa_id = _wa_id_from_payload(
            await self._request(
                "GET",
                f"/api/{credential.session}/lids/{lid}",
                allow_missing=True,
            )
        )
        if wa_id is None:
            wa_id = _wa_id_from_payload(
                await self._request(
                    "GET",
                    f"/api/{credential.session}/contacts",
                    params={"contactId": chat_id},
                    allow_missing=True,
                )
            )
        if wa_id is None:
            log.warning(
                "waha_lid_unresolved",
                session=credential.session,
                chat_id=chat_id,
            )
            return None

        _lid_cache[cache_key] = (wa_id, time.monotonic())
        return wa_id

    def verify_signature(self, raw_body: bytes, headers: dict[str, str], secret: str) -> bool:
        """Authenticate a webhook against the raw body, before JSON parsing."""
        lowered = {key.lower(): value for key, value in headers.items()}
        algorithm = (lowered.get("x-webhook-hmac-algorithm") or "").lower()
        provided = lowered.get("x-webhook-hmac") or ""
        # Pin the algorithm so a caller cannot negotiate a weaker one.
        if algorithm != "sha512" or not provided or not secret:
            return False
        expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha512).hexdigest()
        return hmac.compare_digest(expected, provided.strip().lower())

    def event_id(self, payload: dict[str, Any]) -> str | None:
        body = payload.get("payload")
        if not isinstance(body, dict):
            return None
        if payload.get("event") in {"poll.vote", "poll.vote.failed"}:
            vote = body.get("vote")
            if isinstance(vote, dict) and vote.get("id"):
                return str(vote["id"])[:128]
            return None
        identifier = body.get("id")
        return str(identifier)[:128] if identifier else None

    def is_status_event(self, payload: dict[str, Any]) -> bool:
        return payload.get("event") == "session.status"

    def read_status(self, payload: dict[str, Any]) -> WhatsAppIdentity | None:
        if not self.is_status_event(payload):
            return None
        body = payload.get("payload")
        status = ""
        if isinstance(body, dict):
            status = str(body.get("status") or "")
        return _identity_from_session({"status": status, "me": payload.get("me")})

    def parse_message(self, payload: dict[str, Any]) -> InboundMessage | None:
        if payload.get("event") not in {"message", "message.any"}:
            return None
        body = payload.get("payload")
        if not isinstance(body, dict):
            return None
        # Our own outbound echo would otherwise loop straight back in.
        if body.get("fromMe"):
            return None

        chat_id = str(body.get("from") or "")
        message_id = str(body.get("id") or "")
        if not chat_id or not message_id:
            return None
        # Groups and status broadcasts are not private assistant conversations.
        if chat_id.endswith(_GROUP_SUFFIX) or chat_id == _STATUS_BROADCAST:
            return None

        display_name = _display_name_from_body(body)
        user_id = _user_id_from_body(body, chat_id)
        text = str(body.get("body") or "").strip()
        if text and not _has_media(body):
            return InboundMessage(
                message_id=message_id,
                chat_id=chat_id,
                user_id=user_id,
                display_name=display_name,
                text=text,
            )

        kind = _content_kind(body)
        if kind:
            return InboundMessage(
                message_id=message_id,
                chat_id=chat_id,
                user_id=user_id,
                display_name=display_name,
                content_kind=kind,
            )
        return None

    def parse_choice(self, payload: dict[str, Any]) -> InboundChoice | None:
        event = payload.get("event")
        if event not in {"poll.vote", "poll.vote.failed"}:
            return None
        body = payload.get("payload")
        if not isinstance(body, dict):
            return None
        vote = body.get("vote")
        poll = body.get("poll")
        if not isinstance(vote, dict) or not isinstance(poll, dict):
            return None

        chat_id = str(vote.get("from") or "")
        if not chat_id or chat_id.endswith(_GROUP_SUFFIX):
            return None
        selected_options = vote.get("selectedOptions")
        selected = ""
        if isinstance(selected_options, list) and selected_options:
            selected = str(selected_options[0])

        return InboundChoice(
            message_id=str(vote.get("id") or ""),
            chat_id=chat_id,
            user_id=chat_id,
            display_name="WhatsApp user",
            choice_message_id=str(poll.get("id") or ""),
            selected=selected,
            timestamp=_as_int(vote.get("timestamp")),
            failed=event == "poll.vote.failed" or not selected,
        )

    # ----------------------------------------------------------------- http

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        expect: str = "json",
        allow_missing: bool = False,
        allow_conflict: bool = False,
    ) -> dict[str, Any] | None:
        url = f"{self._base_url}{path}"
        headers = {"X-Api-Key": self._api_key, "Accept": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(self._timeout)) as client:
                response = await client.request(
                    method, url, json=json, params=params, headers=headers
                )
        except httpx.HTTPError as exc:
            raise WhatsAppTransportError(
                "The WhatsApp gateway could not be reached. Check that the service is running."
            ) from exc

        if response.status_code in {404, 422} and allow_missing:
            return None
        if response.status_code in {409, 422} and allow_conflict:
            return None
        if response.is_error:
            detail = _safe_detail(response)
            suffix = f" ({detail})" if detail else ""
            raise WhatsAppTransportError(
                f"The WhatsApp gateway rejected this request (HTTP {response.status_code}){suffix}.",
                status_code=response.status_code,
                detail=detail,
            )

        if expect == "base64":
            import base64

            content_type = response.headers.get("content-type", "")
            if content_type.startswith("image/"):
                return {"data": base64.b64encode(response.content).decode("ascii")}
            body = _json_or_none(response)
            if isinstance(body, dict):
                # WAHA may answer with either a raw image or a JSON envelope.
                return {"data": str(body.get("data") or body.get("qr") or "")}
            return None

        body = _json_or_none(response)
        if isinstance(body, dict):
            return body
        return {} if body is None else {"value": body}


def _json_or_none(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return None


def _safe_detail(response: httpx.Response) -> str:
    """Summarize a failure without echoing credentials back into logs."""
    body = _json_or_none(response)
    if isinstance(body, dict):
        message = body.get("message") or body.get("error") or ""
        return str(message)[:300]
    return ""


def _identity_from_session(payload: dict[str, Any]) -> WhatsAppIdentity:
    status = str(payload.get("status") or "")
    me = payload.get("me")
    wa_id = ""
    push_name = ""
    if isinstance(me, dict):
        wa_id = str(me.get("id") or "")
        push_name = str(me.get("pushName") or "")
    return WhatsAppIdentity(
        wa_id=wa_id,
        phone=_phone_from_wa_id(wa_id),
        push_name=push_name,
        status=_STATUS_MAP.get(status, "pending"),
    )


def is_linked_id(chat_id: str) -> bool:
    return (chat_id or "").lower().endswith(_LID_SUFFIX)


def _wa_id_from_payload(payload: dict[str, Any] | None) -> str | None:
    if not isinstance(payload, dict):
        return None
    for key in ("id", "pn", "phone", "number", "np"):
        wa_id = _normalize_wa_id(str(payload.get(key) or ""))
        if wa_id:
            return wa_id
    return None


def _normalize_wa_id(value: str) -> str | None:
    cleaned = (value or "").strip()
    if not cleaned:
        return None
    if is_linked_id(cleaned):
        return None
    if "@" in cleaned:
        local, _, suffix = cleaned.partition("@")
        suffix_lower = suffix.lower()
        if suffix_lower in {"c.us", "s.us", "s.whatsapp.net"}:
            digits = re.sub(r"\D", "", local)
            return f"{digits}@{suffix_lower}" if digits else None
        return None
    digits = re.sub(r"\D", "", cleaned)
    if 7 <= len(digits) <= 15:
        return f"{digits}@c.us"
    return None


def _display_name_from_body(body: dict[str, Any]) -> str:
    display_name = str(body.get("notifyName") or body.get("pushName") or "").strip()
    if display_name:
        return display_name
    data = body.get("_data")
    if isinstance(data, dict):
        display_name = str(data.get("pushName") or data.get("notifyName") or "").strip()
        if display_name:
            return display_name
    return "WhatsApp user"


def _user_id_from_body(body: dict[str, Any], chat_id: str) -> str:
    """Keep @lid chat ids for replies; use the real JID for patient identity."""
    alternate = _alternate_user_jid(body)
    if alternate:
        return alternate
    return chat_id


def _alternate_user_jid(body: dict[str, Any]) -> str | None:
    data = body.get("_data")
    if not isinstance(data, dict):
        return None
    key = data.get("key")
    if not isinstance(key, dict):
        return None
    alternate = str(key.get("remoteJidAlt") or "").strip()
    return _normalize_wa_id(alternate)


def _phone_from_wa_id(wa_id: str) -> str:
    digits = re.sub(r"\D", "", (wa_id or "").split("@", 1)[0])
    return f"+{digits}" if digits else ""


def _has_media(body: dict[str, Any]) -> bool:
    return bool(body.get("hasMedia")) or bool(body.get("media"))


def _content_kind(body: dict[str, Any]) -> str:
    kind = str(body.get("type") or "").lower()
    if kind in _MEDIA_KINDS:
        return _MEDIA_KINDS[kind]
    if _has_media(body):
        return "files"
    return ""


def _as_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
