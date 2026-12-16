"""Official Meta WhatsApp Business Cloud API transport.

Implements the backend-neutral ``WhatsAppTransport`` Protocol (transport.py), so the
adapter, dispatch and worker never learn which backend carried a message.

Differences from WAHA:
- No QR pairing: a number is connected once it exists in the Meta app, so pairing
  calls report ``connected`` and teardown is a no-op.
- Webhooks are signed with the Meta *app secret* (``X-Hub-Signature-256``). Torri runs
  one Meta app, so the app secret comes from settings; the per-connection webhook
  secret is used as the GET handshake ``hub.verify_token`` instead.
- Delivery receipts (``statuses``) are not session status: they are acknowledged and
  dropped (``read_status`` returns None and ``event_id`` returns None for them).
- Free-form text is only allowed inside the 24h customer-service window; outside it
  Meta requires an approved template (``send_template``).
"""

from __future__ import annotations

import hashlib
import hmac
from typing import Any

import httpx

from src.channels.whatsapp.transport import (
    InboundChoice,
    InboundMessage,
    PairingChallenge,
    WhatsAppCredential,
    WhatsAppIdentity,
    WhatsAppTransportError,
)

GRAPH_BASE_URL = "https://graph.facebook.com"
_MAX_BUTTONS = 3
_MAX_BUTTON_TITLE = 20
_MAX_TEXT = 4096
_MEDIA_KINDS = {
    "image",
    "audio",
    "video",
    "document",
    "sticker",
    "location",
    "contacts",
    "voice",
}


class CloudTransport:
    """Send and receive through Meta's Graph API for one or many phone numbers."""

    name = "cloud"
    requires_pairing = False
    supports_buttons = True
    supports_polls = False
    supports_typing = False

    def __init__(
        self,
        *,
        api_version: str = "v21.0",
        app_secret: str = "",
        base_url: str = GRAPH_BASE_URL,
        timeout_seconds: float = 20.0,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._api_version = api_version.strip("/") or "v21.0"
        self._app_secret = app_secret
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout_seconds
        self._client = http_client

    # ------------------------------------------------------------- session

    async def ensure_session(
        self, credential: WhatsAppCredential, *, webhook_url: str, webhook_secret: str
    ) -> WhatsAppIdentity:
        """Cloud numbers need no session; the webhook URL is set in the Meta app."""
        del webhook_url, webhook_secret
        return await self.describe(credential)

    async def pairing_challenge(self, credential: WhatsAppCredential) -> PairingChallenge:
        del credential
        return PairingChallenge(status="connected")

    async def request_pairing_code(
        self, credential: WhatsAppCredential, phone: str
    ) -> PairingChallenge:
        del credential, phone
        return PairingChallenge(status="connected")

    async def describe(self, credential: WhatsAppCredential) -> WhatsAppIdentity:
        _require(credential)
        body = await self._request(
            "GET",
            credential,
            f"/{credential.phone_number_id}",
            params={"fields": "display_phone_number,verified_name"},
        )
        phone = str(body.get("display_phone_number") or "")
        digits = "".join(ch for ch in phone if ch.isdigit())
        return WhatsAppIdentity(
            wa_id=digits,
            phone=phone,
            push_name=str(body.get("verified_name") or ""),
            status="connected",
        )

    async def teardown(self, credential: WhatsAppCredential, *, logout: bool) -> None:
        """Nothing to stop: disconnecting is done by disabling the connection."""
        del credential, logout

    # ------------------------------------------------------------ outbound

    async def send_text(
        self,
        credential: WhatsAppCredential,
        chat_id: str,
        text: str,
        *,
        reply_to: str = "",
    ) -> str:
        payload: dict[str, Any] = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": _recipient(chat_id),
            "type": "text",
            "text": {"body": text[:_MAX_TEXT], "preview_url": False},
        }
        if reply_to:
            payload["context"] = {"message_id": reply_to}
        return await self._send(credential, payload)

    async def send_choice(
        self,
        credential: WhatsAppCredential,
        chat_id: str,
        question: str,
        options: list[str],
        *,
        reply_to: str = "",
    ) -> str:
        """Native reply buttons for up to three options; a numbered list otherwise."""
        if not options or len(options) > _MAX_BUTTONS:
            lines = [question, ""] + [f"{i}. {opt}" for i, opt in enumerate(options, start=1)]
            if options:
                lines += ["", "Reply with the number of your choice."]
            return await self.send_text(credential, chat_id, "\n".join(lines), reply_to=reply_to)
        buttons = [
            {
                "type": "reply",
                "reply": {"id": f"choice:{i}", "title": opt[:_MAX_BUTTON_TITLE]},
            }
            for i, opt in enumerate(options, start=1)
        ]
        payload: dict[str, Any] = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": _recipient(chat_id),
            "type": "interactive",
            "interactive": {
                "type": "button",
                "body": {"text": question[:1024]},
                "action": {"buttons": buttons},
            },
        }
        if reply_to:
            payload["context"] = {"message_id": reply_to}
        return await self._send(credential, payload)

    async def send_template(
        self,
        credential: WhatsAppCredential,
        to: str,
        template_name: str,
        language_code: str = "en_US",
        components: list[dict[str, Any]] | None = None,
    ) -> str:
        """Send an approved template: the only message Meta allows outside the 24h window."""
        template: dict[str, Any] = {"name": template_name, "language": {"code": language_code}}
        if components:
            template["components"] = components
        payload = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": _recipient(to),
            "type": "template",
            "template": template,
        }
        return await self._send(credential, payload)

    async def set_typing(self, credential: WhatsAppCredential, chat_id: str, *, on: bool) -> None:
        """The Cloud API has no plain typing indicator; nothing to do."""
        del credential, chat_id, on

    async def react(
        self, credential: WhatsAppCredential, chat_id: str, message_id: str, emoji: str
    ) -> None:
        payload = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": _recipient(chat_id),
            "type": "reaction",
            "reaction": {"message_id": message_id, "emoji": emoji},
        }
        await self._send(credential, payload)

    # ------------------------------------------------------------- inbound

    def verify_signature(self, raw_body: bytes, headers: dict[str, str], secret: str) -> bool:
        """Check ``X-Hub-Signature-256`` against the Meta app secret.

        The configured app secret wins; ``secret`` is a fallback for deployments that
        store the app secret on the connection instead.
        """
        key = self._app_secret or secret
        if not key:
            return False
        received = ""
        for name, value in headers.items():
            if name.lower() == "x-hub-signature-256":
                received = str(value or "")
                break
        if not received.startswith("sha256="):
            return False
        expected = "sha256=" + hmac.new(key.encode(), raw_body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, received)

    def event_id(self, payload: dict[str, Any]) -> str | None:
        message = _first_message(payload)
        if message is None:
            return None
        return str(message.get("id") or "") or None

    def is_status_event(self, payload: dict[str, Any]) -> bool:
        value = _first_value(payload)
        if value is None:
            return False
        return bool(value.get("statuses")) and not value.get("messages")

    def read_status(self, payload: dict[str, Any]) -> WhatsAppIdentity | None:
        """Delivery/read receipts are not session status; the route acks them and moves on."""
        del payload
        return None

    def parse_message(self, payload: dict[str, Any]) -> InboundMessage | None:
        message = _first_message(payload)
        if message is None:
            return None
        kind = str(message.get("type") or "")
        if kind in {"interactive", "button"}:
            return None  # a tapped choice — parse_choice handles it
        sender = str(message.get("from") or "")
        if not sender:
            return None
        base = {
            "message_id": str(message.get("id") or ""),
            "chat_id": sender,
            "user_id": sender,
            "display_name": _display_name(payload, sender),
        }
        if kind == "text":
            body = str((message.get("text") or {}).get("body") or "")
            return InboundMessage(**base, text=body)
        if kind in _MEDIA_KINDS:
            return InboundMessage(**base, content_kind=kind)
        return InboundMessage(**base, content_kind=kind or "unsupported")

    def parse_choice(self, payload: dict[str, Any]) -> InboundChoice | None:
        message = _first_message(payload)
        if message is None:
            return None
        kind = str(message.get("type") or "")
        selected = ""
        if kind == "interactive":
            interactive = message.get("interactive") or {}
            reply = interactive.get("button_reply") or interactive.get("list_reply") or {}
            selected = str(reply.get("title") or "")
        elif kind == "button":  # quick-reply button on a template
            selected = str((message.get("button") or {}).get("text") or "")
        else:
            return None
        sender = str(message.get("from") or "")
        return InboundChoice(
            message_id=str(message.get("id") or ""),
            chat_id=sender,
            user_id=sender,
            display_name=_display_name(payload, sender),
            choice_message_id=str((message.get("context") or {}).get("id") or ""),
            selected=selected,
            timestamp=_as_int(message.get("timestamp")),
            failed=not selected,
        )

    # ------------------------------------------------------------ internals

    async def _send(self, credential: WhatsAppCredential, payload: dict[str, Any]) -> str:
        _require(credential)
        body = await self._request(
            "POST", credential, f"/{credential.phone_number_id}/messages", json=payload
        )
        messages = body.get("messages")
        if isinstance(messages, list) and messages and isinstance(messages[0], dict):
            return str(messages[0].get("id") or "")
        return ""

    async def _request(
        self,
        method: str,
        credential: WhatsAppCredential,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{self._base_url}/{self._api_version}{path}"
        headers = {"Authorization": f"Bearer {credential.access_token}"}
        try:
            if self._client is not None:
                response = await self._client.request(
                    method, url, json=json, params=params, headers=headers, timeout=self._timeout
                )
            else:
                async with httpx.AsyncClient(timeout=self._timeout) as client:
                    response = await client.request(
                        method, url, json=json, params=params, headers=headers
                    )
        except httpx.HTTPError as exc:
            raise WhatsAppTransportError(
                "The WhatsApp Cloud API could not be reached. Try again shortly."
            ) from exc
        if response.status_code >= 400:
            detail = _safe_detail(response)
            suffix = f" ({detail})" if detail else ""
            raise WhatsAppTransportError(
                f"The WhatsApp Cloud API rejected this request (HTTP {response.status_code}){suffix}.",
                status_code=response.status_code,
                detail=detail,
            )
        body = _json_or_none(response)
        return body if isinstance(body, dict) else {}


def _require(credential: WhatsAppCredential) -> None:
    if not credential.phone_number_id or not credential.access_token:
        raise WhatsAppTransportError(
            "This WhatsApp Cloud connection is missing its phone number ID or access token."
        )


def _recipient(chat_id: str) -> str:
    """Cloud API wants bare digits; tolerate WAHA-style ``123@c.us`` ids."""
    return chat_id.split("@", 1)[0].lstrip("+")


def _first_value(payload: dict[str, Any]) -> dict[str, Any] | None:
    try:
        value = payload["entry"][0]["changes"][0]["value"]
    except (KeyError, IndexError, TypeError):
        return None
    return value if isinstance(value, dict) else None


def _first_message(payload: dict[str, Any]) -> dict[str, Any] | None:
    value = _first_value(payload)
    if value is None:
        return None
    messages = value.get("messages")
    if isinstance(messages, list) and messages and isinstance(messages[0], dict):
        return messages[0]
    return None


def _display_name(payload: dict[str, Any], sender: str) -> str:
    value = _first_value(payload) or {}
    for contact in value.get("contacts") or []:
        if isinstance(contact, dict) and (
            not contact.get("wa_id") or str(contact.get("wa_id")) == sender
        ):
            return str((contact.get("profile") or {}).get("name") or "")
    return ""


def _json_or_none(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return None


def _safe_detail(response: httpx.Response) -> str:
    """Meta error text only — never the request, headers or token."""
    body = _json_or_none(response)
    if isinstance(body, dict):
        error = body.get("error")
        if isinstance(error, dict):
            code = error.get("code")
            message = str(error.get("message") or "")
            text = f"{code}: {message}" if code else message
            return text[:300]
    return ""


def _as_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
