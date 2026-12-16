"""Contracts and catalog metadata for messaging providers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol


@dataclass(frozen=True)
class InboundText:
    event_id: str
    user_id: str
    chat_id: str
    text: str
    display_name: str


@dataclass(frozen=True)
class InboundCallback:
    event_id: str
    callback_id: str
    user_id: str
    chat_id: str
    data: str
    display_name: str
    message_id: str | None = None


@dataclass(frozen=True)
class InboundUnsupportedContent:
    """A provider update we deliberately decline before it reaches an agent."""

    event_id: str
    user_id: str
    chat_id: str
    content_kind: str
    display_name: str


InboundEvent = InboundText | InboundCallback | InboundUnsupportedContent


@dataclass
class LiveReply:
    """Provider-neutral state for one visible in-progress response."""

    message_id: str | None = None
    draft_id: int | None = None
    # Providers may choose a temporary rich/text draft before falling back to
    # an editable durable message. The transport owns the concrete semantics.
    mode: str = "edit"


@dataclass
class LiveProgress:
    """Provider-neutral state for the durable execution summary of a turn."""

    message_id: str


class ChannelProviderAdapter(Protocol):
    provider: str

    async def verify_token(self, token: str) -> dict[str, Any]: ...

    async def register_webhook(self, token: str, *, url: str, secret: str) -> None: ...

    async def get_webhook_info(self, token: str) -> dict[str, Any]: ...

    async def update_profile(self, token: str, config: dict[str, Any]) -> None: ...

    async def restore_command_menu(self, token: str) -> None: ...

    def parse_update(
        self, payload: dict[str, Any], *, credential: str = ""
    ) -> InboundEvent | None: ...

    async def send_typing(self, token: str, chat_id: str) -> None: ...

    async def send_message(
        self,
        token: str,
        chat_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
        quick_replies: list[list[str]] | None = None,
    ) -> str: ...

    async def edit_message(
        self,
        token: str,
        chat_id: str,
        message_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
    ) -> None: ...

    async def answer_callback(self, token: str, callback_id: str, text: str = "") -> None: ...

    async def start_live_progress(
        self, token: str, chat_id: str, initial_text: str
    ) -> LiveProgress: ...

    async def update_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None: ...

    async def finalize_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None: ...

    async def cancel_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None: ...

    async def start_live_reply(self, token: str, chat_id: str, initial_text: str) -> LiveReply: ...

    async def update_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> None: ...

    async def finalize_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> str: ...

    async def replace_with_approval(
        self,
        token: str,
        chat_id: str,
        reply: LiveReply,
        text: str,
        buttons: list[list[dict[str, str]]],
    ) -> str: ...

    async def cancel_live_reply(self, token: str, chat_id: str, reply: LiveReply) -> None: ...


PROVIDER_LIBRARY = [
    {
        "id": "telegram",
        "name": "Telegram",
        "state": "available",
        "capabilities": [
            "Private chats",
            "Invite QR",
            "Text-only messages",
            "Typing",
            "Streaming fallback",
            "Inline approvals",
        ],
        "description": "Connect a BotFather bot to one domain and enrol users with signed deep links.",
    },
    {
        "id": "whatsapp",
        "name": "WhatsApp",
        "state": "available",
        "capabilities": [
            "QR pairing",
            "One number per agent",
            "Text-only messages",
            "Typing",
            "Poll approvals",
            "Unofficial gateway",
        ],
        "description": (
            "Link one WhatsApp number by scanning a QR code. This uses an unofficial "
            "gateway rather than the WhatsApp Business API, so use a dedicated number."
        ),
    },
]
