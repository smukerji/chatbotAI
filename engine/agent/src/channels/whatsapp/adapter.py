"""WhatsApp provider adapter.

Satisfies the same ChannelProviderAdapter Protocol as Telegram, so dispatch,
the worker, invites, and publish activation are shared unchanged. Everything
backend-specific sits behind WhatsAppTransport.

Two WhatsApp facts shape this file:

* There is no outbound edit, so the live-reply lifecycle shows a typing
  indicator during the turn and sends exactly one message at the end rather
  than editing a placeholder.
* Interactive surfaces are fragile upstream, so an approval is asked as a poll
  and the numbered text reply stays a first-class way to answer.
"""

from __future__ import annotations

import re
from typing import Any

from src.channels.providers import (
    InboundCallback,
    InboundEvent,
    InboundText,
    InboundUnsupportedContent,
    LiveProgress,
    LiveReply,
)
from src.channels.whatsapp.transport import (
    InboundChoice,
    WhatsAppCredential,
    WhatsAppTransport,
    WhatsAppTransportError,
)
from src.channels.whatsapp.waha import is_linked_id
from src.channels.whatsapp_format import format_whatsapp_text

_MAX_MESSAGE_CHARACTERS = 4_000
# WhatsApp shows "typing" for roughly 25s. The shared presenter ticks far more
# often than that, so refreshes are throttled here rather than in the presenter.
_TYPING_REFRESH_SECONDS = 5.0

_APPROVE = "Approve"
_REJECT = "Reject"


class WhatsAppAdapter:
    """Provider-facing behavior for a QR-paired or Cloud WhatsApp number."""

    provider = "whatsapp"
    # No draft or edit API exists; the worker uses typing plus one final message.
    supports_rich_drafts = False
    connect_kind = "pairing"
    supports_invites = False

    def __init__(
        self,
        *,
        transports: dict[str, WhatsAppTransport],
        poll_approvals_enabled: bool = True,
    ) -> None:
        self._transports = transports
        self._poll_approvals_enabled = poll_approvals_enabled

    # --------------------------------------------------------------- helpers

    def _transport(self, credential: str) -> tuple[WhatsAppTransport, WhatsAppCredential]:
        parsed = WhatsAppCredential.from_token(credential)
        transport = self._transports.get(parsed.transport)
        if transport is None:
            raise WhatsAppTransportError(
                f"This channel is configured for an unavailable WhatsApp backend "
                f"({parsed.transport!r})."
            )
        return transport, parsed

    # ------------------------------------------------------------ connection

    async def verify_token(self, token: str) -> dict[str, Any]:
        """Report the paired number. Pairing itself happens over the admin routes."""
        transport, credential = self._transport(token)
        identity = await transport.describe(credential)
        return identity.as_provider_identity(credential=credential)

    async def register_webhook(self, token: str, *, url: str, secret: str) -> None:
        """Re-assert session webhook configuration at publish time."""
        transport, credential = self._transport(token)
        await transport.ensure_session(credential, webhook_url=url, webhook_secret=secret)

    async def get_webhook_info(self, token: str) -> dict[str, Any]:
        """Report delivery health for Studio.

        WAHA holds webhook configuration inside the session rather than
        exposing a dedicated endpoint, so session state is the health signal.
        """
        transport, credential = self._transport(token)
        identity = await transport.describe(credential)
        return {
            "session": credential.session,
            "status": identity.status,
            "wa_id": identity.wa_id,
        }

    async def update_profile(self, token: str, config: dict[str, Any]) -> None:
        """WhatsApp exposes no bot profile to write.

        Display name, commands, and menu buttons are Telegram concepts. The
        published presentation still drives the welcome message and suggested
        prompts, which this channel renders as ordinary text.
        """
        return None

    async def restore_command_menu(self, token: str) -> None:
        """WhatsApp has no command menu to restore."""
        return None

    # --------------------------------------------------------------- inbound

    def parse_update(self, payload: dict[str, Any], *, credential: str = "") -> InboundEvent | None:
        transport, _ = self._transport(credential)

        if choice := transport.parse_choice(payload):
            return _choice_to_event(choice)

        message = transport.parse_message(payload)
        if message is None:
            return None
        if message.content_kind:
            return InboundUnsupportedContent(
                event_id=message.message_id,
                user_id=message.user_id,
                chat_id=message.chat_id,
                content_kind=message.content_kind,
                display_name=message.display_name,
            )

        ordinal = _ordinal_choice(message.text)
        if ordinal:
            # A bare "1"/"2" may be answering an approval. Dispatch resolves it
            # against the pending record and falls back to normal text when
            # there is nothing to decide.
            return InboundCallback(
                event_id=message.message_id,
                callback_id="",
                user_id=message.user_id,
                chat_id=message.chat_id,
                data=f"wa-ordinal:{ordinal}:{message.text.strip()}",
                display_name=message.display_name,
            )
        return InboundText(
            event_id=message.message_id,
            user_id=message.user_id,
            chat_id=message.chat_id,
            text=message.text,
            display_name=message.display_name,
        )

    async def start_pairing(self, token: str, *, webhook_url: str, secret: str) -> Any:
        """Ensure the session exists before returning the current QR challenge."""
        transport, credential = self._transport(token)
        await transport.ensure_session(credential, webhook_url=webhook_url, webhook_secret=secret)
        return await transport.pairing_challenge(credential)

    async def request_pairing_code(
        self, token: str, *, webhook_url: str, secret: str, phone: str
    ) -> Any:
        transport, credential = self._transport(token)
        await transport.ensure_session(credential, webhook_url=webhook_url, webhook_secret=secret)
        return await transport.request_pairing_code(credential, phone)

    async def disconnect(self, token: str) -> None:
        transport, credential = self._transport(token)
        await transport.teardown(credential, logout=True)

    def verify_webhook(
        self, token: str, raw_body: bytes, headers: dict[str, str], secret: str
    ) -> bool:
        """Validate a WAHA HMAC without leaking transport details to the route."""
        transport, _ = self._transport(token)
        return transport.verify_signature(raw_body, headers, secret)

    def webhook_event_id(self, token: str, payload: dict[str, Any]) -> str | None:
        transport, _ = self._transport(token)
        return transport.event_id(payload)

    def webhook_status(self, token: str, payload: dict[str, Any]) -> dict[str, str] | None:
        transport, credential = self._transport(token)
        identity = transport.read_status(payload)
        return identity.as_provider_identity(credential=credential) if identity else None

    async def resolve_inbound_identity(self, token: str, inbound: InboundEvent) -> InboundEvent:
        """Resolve @lid senders to @c.us for patient matching; keep chat_id for replies."""
        if not is_linked_id(inbound.chat_id):
            return inbound
        transport, credential = self._transport(token)
        if not hasattr(transport, "resolve_linked_id"):
            return inbound
        resolved = await transport.resolve_linked_id(credential, inbound.chat_id)
        if not resolved:
            return inbound
        return _with_resolved_user_id(inbound, resolved)

    # -------------------------------------------------------------- outbound

    async def send_typing(self, token: str, chat_id: str) -> None:
        transport, credential = self._transport(token)
        if transport.supports_typing:
            await transport.set_typing(credential, chat_id, on=True)

    async def send_message(
        self,
        token: str,
        chat_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
        quick_replies: list[list[str]] | None = None,
    ) -> str:
        """Send one answer, appending quick replies as text.

        WhatsApp has no persistent keyboard, so suggested prompts are listed in
        the message body instead of being silently dropped.
        """
        transport, credential = self._transport(token)
        body = format_whatsapp_text(text).text
        if quick_replies:
            body = f"{body}\n\n{_quick_reply_hint(quick_replies)}"

        first_id = ""
        for index, chunk in enumerate(_split_message(body)):
            message_id = await transport.send_text(credential, chat_id, chunk)
            if index == 0:
                first_id = message_id
        return first_id

    async def edit_message(
        self,
        token: str,
        chat_id: str,
        message_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
    ) -> None:
        """WhatsApp cannot edit a sent message, so send the outcome instead.

        Dispatch calls this to update an approval message once it is resolved;
        a silent no-op would leave the participant without confirmation.
        """
        transport, credential = self._transport(token)
        await transport.send_text(credential, chat_id, format_whatsapp_text(text).text)

    async def answer_callback(self, token: str, callback_id: str, text: str = "") -> None:
        """No toast surface exists on WhatsApp; the outcome message covers it."""
        return None

    # --------------------------------------------------------- live progress

    async def start_live_progress(
        self, token: str, chat_id: str, initial_text: str
    ) -> LiveProgress:
        """Keep the execution summary off WhatsApp.

        On Telegram this is a second durable message that gets edited as the
        turn advances. WhatsApp cannot edit, so the same behavior would post a
        running commentary of unmodifiable messages beside the answer. The
        typing indicator carries progress here instead, and the empty id tells
        the caller there is no progress message to record or update.
        """
        return LiveProgress(message_id="")

    async def update_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        return None

    async def finalize_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        return None

    async def cancel_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        return None

    # ------------------------------------------------------------ live reply

    async def start_live_reply(self, token: str, chat_id: str, initial_text: str) -> LiveReply:
        """Show typing and send nothing, so the turn produces one clean message."""
        transport, credential = self._transport(token)
        if transport.supports_typing:
            await transport.set_typing(credential, chat_id, on=True)
        return LiveReply(mode="typing")

    async def update_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> None:
        transport, credential = self._transport(token)
        if not transport.supports_typing:
            return
        now = _monotonic()
        if now - (reply.draft_id or 0) < _TYPING_REFRESH_SECONDS:
            return
        # draft_id is unused on this transport, so it carries the last refresh.
        reply.draft_id = int(now)
        await transport.set_typing(credential, chat_id, on=True)

    async def finalize_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> str:
        transport, credential = self._transport(token)
        if transport.supports_typing:
            await transport.set_typing(credential, chat_id, on=False)

        body = format_whatsapp_text(text).text
        first_id = ""
        for index, chunk in enumerate(_split_message(body)):
            message_id = await transport.send_text(credential, chat_id, chunk)
            if index == 0:
                first_id = message_id
        reply.message_id = first_id
        return first_id

    async def replace_with_approval(
        self,
        token: str,
        chat_id: str,
        reply: LiveReply,
        text: str,
        buttons: list[list[dict[str, str]]],
    ) -> str:
        """Ask for a decision as a poll, with a numbered text fallback.

        The returned id is stored as the approval's provider message id, which
        is how an inbound vote is matched back to the pending decision.
        """
        transport, credential = self._transport(token)
        if transport.supports_typing:
            await transport.set_typing(credential, chat_id, on=False)

        body = format_whatsapp_text(text).text
        labels = _button_labels(buttons)
        use_poll = self._poll_approvals_enabled and transport.supports_polls

        if transport.supports_buttons and not transport.supports_polls:
            # Official Cloud API: one message with native reply buttons. A tapped
            # button arrives with context.id = this message's id.
            try:
                button_id = await transport.send_choice(
                    credential, chat_id, body, [labels["approve"], labels["reject"]]
                )
            except WhatsAppTransportError:
                button_id = ""
            if button_id:
                return button_id

        if use_poll:
            await transport.send_text(credential, chat_id, body)
            question = labels["question"]
            poll_id = await transport.send_choice(
                credential, chat_id, question, [labels["approve"], labels["reject"]]
            )
            if poll_id:
                return poll_id

        # Either polls are disabled, or the gateway refused this one. The text
        # path must keep working: a stuck approval blocks the whole turn.
        prompt = (
            f"{body}\n\n"
            f"Reply *1* to {labels['approve'].lower()}.\n"
            f"Reply *2* to {labels['reject'].lower()}."
        )
        return await transport.send_text(credential, chat_id, prompt)

    async def cancel_live_reply(self, token: str, chat_id: str, reply: LiveReply) -> None:
        transport, credential = self._transport(token)
        if transport.supports_typing:
            await transport.set_typing(credential, chat_id, on=False)


def _with_resolved_user_id(inbound: InboundEvent, user_id: str) -> InboundEvent:
    if isinstance(inbound, InboundText):
        return InboundText(
            event_id=inbound.event_id,
            user_id=user_id,
            chat_id=inbound.chat_id,
            text=inbound.text,
            display_name=inbound.display_name,
        )
    if isinstance(inbound, InboundCallback):
        return InboundCallback(
            event_id=inbound.event_id,
            callback_id=inbound.callback_id,
            user_id=user_id,
            chat_id=inbound.chat_id,
            data=inbound.data,
            display_name=inbound.display_name,
            message_id=inbound.message_id,
        )
    return InboundUnsupportedContent(
        event_id=inbound.event_id,
        user_id=user_id,
        chat_id=inbound.chat_id,
        content_kind=inbound.content_kind,
        display_name=inbound.display_name,
    )


def _choice_to_event(choice: InboundChoice) -> InboundEvent | None:
    """Turn a tapped decision into the callback shape dispatch already handles."""
    if choice.failed:
        # The gateway could not read the vote. Leave the approval pending and
        # tell the participant how to answer in text instead.
        return InboundText(
            event_id=choice.message_id,
            user_id=choice.user_id,
            chat_id=choice.chat_id,
            text="__wa_vote_unreadable__",
            display_name=choice.display_name,
        )
    selected = choice.selected.strip().lower()
    if selected.startswith("approve"):
        decision = "approve"
    elif selected.startswith("reject"):
        decision = "reject"
    else:
        # A renamed or malformed poll option must not become an accidental
        # rejection. Leave the existing approval pending instead.
        return InboundText(
            event_id=choice.message_id,
            user_id=choice.user_id,
            chat_id=choice.chat_id,
            text="__wa_vote_unreadable__",
            display_name=choice.display_name,
        )
    return InboundCallback(
        event_id=choice.message_id,
        callback_id="",
        user_id=choice.user_id,
        chat_id=choice.chat_id,
        data=f"wa-poll:{choice.choice_message_id}:{decision}:{choice.timestamp}",
        display_name=choice.display_name,
    )


def _button_labels(buttons: list[list[dict[str, str]]]) -> dict[str, str]:
    """Read approve/reject wording from the buttons dispatch already built."""
    approve, reject = _APPROVE, _REJECT
    for row in buttons or []:
        for button in row:
            data = str(button.get("callback_data") or "")
            text = str(button.get("text") or "").strip()
            if not text:
                continue
            if data.endswith(":approve"):
                approve = text
            elif data.endswith(":reject"):
                reject = text
    return {"approve": approve, "reject": reject, "question": "Approve this action?"}


def _ordinal_choice(text: str) -> str:
    normalized = re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()
    if normalized in {"1", "2"}:
        return normalized
    option_match = re.search(r"\b(?:option|opt)\s*([12])\b", normalized)
    if option_match:
        return option_match.group(1)
    if re.search(r"\b(approve|approved|accept|accepted|allow|allowed|go ahead|yes)\b", normalized):
        return "1"
    if re.search(
        r"\b(reject|rejected|decline|declined|deny|denied|cancel|cancelled|no)\b", normalized
    ):
        return "2"
    return ""


def _quick_reply_hint(quick_replies: list[list[str]]) -> str:
    labels = [label for row in quick_replies for label in row if label]
    if not labels:
        return ""
    return "You can also send: " + ", ".join(labels)


def _split_message(text: str) -> list[str]:
    """Split a long answer at natural boundaries, mirroring the Telegram rule."""
    if len(text) <= _MAX_MESSAGE_CHARACTERS:
        return [text or "I couldn't generate a response."]

    chunks: list[str] = []
    remaining = text
    while len(remaining) > _MAX_MESSAGE_CHARACTERS:
        boundary = max(
            remaining.rfind("\n\n", 0, _MAX_MESSAGE_CHARACTERS),
            remaining.rfind("\n", 0, _MAX_MESSAGE_CHARACTERS),
            remaining.rfind(" ", 0, _MAX_MESSAGE_CHARACTERS),
        )
        if boundary <= 0:
            boundary = _MAX_MESSAGE_CHARACTERS
        chunks.append(remaining[:boundary].rstrip())
        remaining = remaining[boundary:].lstrip()
    if remaining:
        chunks.append(remaining)
    return chunks


def _monotonic() -> float:
    from time import monotonic

    return monotonic()
