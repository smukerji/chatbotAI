"""The backend-neutral WhatsApp contract.

WAHA (unofficial, QR-paired) implements this today. The official Business Cloud
API is expected to implement the same Protocol later, which is why nothing here
mentions sessions, QR codes, or Meta: the adapter above must not learn which
backend is carrying a message.

Capability flags exist because the two backends differ in what they can render.
WAHA has working polls but deprecated buttons; Cloud has native buttons and no
typing indicator. Callers branch on the flag, never on the transport name.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol


class WhatsAppTransportError(RuntimeError):
    """A WhatsApp backend failure that is safe to surface to an operator.

    Carries no credential material: the message reaches Studio health output
    and channel error columns.
    """

    def __init__(self, message: str, *, status_code: int = 0, detail: str = "") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail


@dataclass(frozen=True)
class WhatsAppCredential:
    """Everything needed to act as one connected WhatsApp number.

    Persisted as encrypted JSON in ChannelConnection.credential_encrypted. The
    WAHA server key is deliberately absent: it is server-wide, lives in
    settings, and must stay rotatable without rewriting every row.
    """

    transport: str = "waha"
    session: str = ""
    phone_number_id: str = ""
    access_token: str = ""
    pin: str = ""
    """Cloud only: the number's two-step verification PIN, set when Torri registered
    it (Embedded Signup). Needed to re-register; secret, so it lives here."""

    @classmethod
    def from_token(cls, token: str) -> WhatsAppCredential:
        """Read the packed credential, tolerating a bare legacy session name."""
        import json

        text = (token or "").strip()
        if not text:
            return cls()
        if not text.startswith("{"):
            return cls(transport="waha", session=text)
        try:
            data = json.loads(text)
        except ValueError:
            return cls(transport="waha", session=text)
        if not isinstance(data, dict):
            return cls()
        return cls(
            transport=str(data.get("transport") or "waha"),
            session=str(data.get("session") or ""),
            phone_number_id=str(data.get("phone_number_id") or ""),
            access_token=str(data.get("access_token") or ""),
            pin=str(data.get("pin") or ""),
        )

    def to_token(self) -> str:
        import json

        payload = {"transport": self.transport}
        if self.session:
            payload["session"] = self.session
        if self.phone_number_id:
            payload["phone_number_id"] = self.phone_number_id
        if self.access_token:
            payload["access_token"] = self.access_token
        if self.pin:
            payload["pin"] = self.pin
        return json.dumps(payload, separators=(",", ":"))


@dataclass(frozen=True)
class WhatsAppIdentity:
    """The connected number as the backend reports it."""

    wa_id: str = ""
    phone: str = ""
    push_name: str = ""
    status: str = ""
    """Normalized lifecycle: pending, pairing, verified, disconnected, attention."""

    def as_provider_identity(self, *, credential: WhatsAppCredential) -> dict[str, str]:
        """Shape the browser-visible identity blob. Never include a secret."""
        return {
            "wa_id": self.wa_id,
            "phone": self.phone,
            "push_name": self.push_name,
            "session": credential.session,
            "transport": credential.transport,
            "session_status": self.status,
        }


@dataclass(frozen=True)
class PairingChallenge:
    """What the operator must do to finish linking a number."""

    status: str
    qr_png_base64: str = ""
    pairing_code: str = ""
    expires_in_seconds: int = 0


@dataclass(frozen=True)
class InboundMessage:
    """One normalized inbound message, before channel policy is applied."""

    message_id: str
    chat_id: str
    user_id: str
    display_name: str
    text: str = ""
    content_kind: str = ""
    """Set when the participant sent media instead of text; declined upstream."""


@dataclass(frozen=True)
class InboundChoice:
    """A tapped decision: a WAHA poll vote, or a Cloud interactive reply."""

    message_id: str
    chat_id: str
    user_id: str
    display_name: str
    choice_message_id: str
    """The id of the question message, used to find the pending approval."""
    selected: str
    timestamp: int = 0
    """Backend seconds. Votes can arrive out of order; the larger value wins."""
    failed: bool = False
    """True when the backend could not read the vote. Leave the decision open."""


class WhatsAppTransport(Protocol):
    name: str
    requires_pairing: bool
    supports_buttons: bool
    supports_polls: bool
    supports_typing: bool

    async def ensure_session(
        self, credential: WhatsAppCredential, *, webhook_url: str, webhook_secret: str
    ) -> WhatsAppIdentity: ...

    async def pairing_challenge(self, credential: WhatsAppCredential) -> PairingChallenge: ...

    async def request_pairing_code(
        self, credential: WhatsAppCredential, phone: str
    ) -> PairingChallenge: ...

    async def describe(self, credential: WhatsAppCredential) -> WhatsAppIdentity: ...

    async def teardown(self, credential: WhatsAppCredential, *, logout: bool) -> None: ...

    async def send_text(
        self,
        credential: WhatsAppCredential,
        chat_id: str,
        text: str,
        *,
        reply_to: str = "",
    ) -> str: ...

    async def send_choice(
        self,
        credential: WhatsAppCredential,
        chat_id: str,
        question: str,
        options: list[str],
        *,
        reply_to: str = "",
    ) -> str:
        """Ask for one tappable decision, however this backend expresses it."""
        ...

    async def set_typing(
        self, credential: WhatsAppCredential, chat_id: str, *, on: bool
    ) -> None: ...

    async def react(
        self, credential: WhatsAppCredential, chat_id: str, message_id: str, emoji: str
    ) -> None: ...

    def verify_signature(self, raw_body: bytes, headers: dict[str, str], secret: str) -> bool: ...

    def event_id(self, payload: dict[str, Any]) -> str | None: ...

    def is_status_event(self, payload: dict[str, Any]) -> bool: ...

    def read_status(self, payload: dict[str, Any]) -> WhatsAppIdentity | None: ...

    def parse_message(self, payload: dict[str, Any]) -> InboundMessage | None: ...

    def parse_choice(self, payload: dict[str, Any]) -> InboundChoice | None: ...
