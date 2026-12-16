"""Business-initiated WhatsApp messaging: consent, the 24-hour window, and context handoff.

Meta's rules this module enforces:
- Inside 24 hours of the customer's last message, any free-form text may be sent.
- Outside that window, only a Meta-approved *template* may be sent, and only to a
  customer who agreed to receive messages (opt-in).
- A customer who opted out ("STOP") is never messaged first again until they opt back in.

So that the agent understands a reply like "YES", every business-sent message is queued
as context and shown to the agent on the customer's next turn.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import select

from src.agents.session_tracking import record_chat_message
from src.channels.registry import get_provider
from src.core.crypto import decrypt_credential
from src.models.channel import (
    ChannelConnection,
    ChannelConversation,
    ChannelDelivery,
    ChannelParticipant,
)
from src.models.customer_messaging import CustomerMessagingState

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

log = structlog.get_logger(__name__)

SERVICE_WINDOW = timedelta(hours=24)
STOP_WORDS = {"STOP", "UNSUBSCRIBE", "STOP ALL", "OPT OUT", "OPTOUT"}
START_WORDS = {"START", "SUBSCRIBE", "OPT IN", "OPTIN"}
_MAX_PENDING_CONTEXT = 4000


class OutboundError(Exception):
    """A send that policy refuses; ``code`` is stable for API clients."""

    def __init__(self, code: str, message: str, status_code: int = 409) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


@dataclass
class TemplateSpec:
    name: str
    language: str = "en_US"
    body_params: list[str] = field(default_factory=list)


def normalize_phone(raw: str) -> str:
    digits = re.sub(r"\D", "", raw or "")
    if not 8 <= len(digits) <= 15:
        raise OutboundError("invalid_phone", "phone must include the country code, e.g. 85291234567", 422)
    return digits


async def get_state(
    session: AsyncSession, connection_id: str, phone: str, *, create: bool = True
) -> CustomerMessagingState | None:
    state = (
        await session.execute(
            select(CustomerMessagingState).where(
                CustomerMessagingState.connection_id == connection_id,
                CustomerMessagingState.phone == phone,
            )
        )
    ).scalar_one_or_none()
    if state is None and create:
        state = CustomerMessagingState(connection_id=connection_id, phone=phone)
        session.add(state)
        await session.flush()
    return state


def window_open(state: CustomerMessagingState, now: datetime | None = None) -> bool:
    last = state.last_customer_message_at
    return last is not None and (now or datetime.utcnow()) - last < SERVICE_WINDOW


def window_closes_at(state: CustomerMessagingState) -> datetime | None:
    return state.last_customer_message_at + SERVICE_WINDOW if state.last_customer_message_at else None


async def set_consent(
    session: AsyncSession,
    connection: ChannelConnection,
    phone: str,
    *,
    opted_in: bool,
    source: str,
    display_name: str = "",
) -> CustomerMessagingState:
    state = await get_state(session, connection.id, normalize_phone(phone))
    assert state is not None
    now = datetime.utcnow()
    if display_name:
        state.display_name = display_name
    if opted_in:
        state.opted_in, state.opt_in_source, state.opted_in_at = True, source, now
        state.opted_out_at = None
    else:
        state.opted_in, state.opted_out_at = False, now
    return state


# --- inbound side: called for every customer text before the agent runs ------------------


async def on_customer_message(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    text: str,
    *,
    consume_context: bool = True,
) -> str | None:
    """Update the window and consent; return the text the agent should see, or ``None``
    when the message was a STOP/START keyword that is fully handled here.

    ``consume_context=False`` (used during a human takeover) leaves business-sent
    context queued for the agent's next real turn."""
    if connection.provider != "whatsapp":
        return text
    try:
        phone = normalize_phone(participant.provider_user_id)
    except OutboundError:
        return text
    state = await get_state(session, connection.id, phone)
    assert state is not None
    state.last_customer_message_at = datetime.utcnow()
    if participant.display_name and not state.display_name:
        state.display_name = participant.display_name
    keyword = " ".join(text.strip().upper().split())
    provider = get_provider(connection.provider)
    token = decrypt_credential(connection.credential_encrypted)
    if keyword in STOP_WORDS:
        state.opted_in, state.opted_out_at = False, datetime.utcnow()
        await session.commit()
        await provider.send_message(
            token,
            participant.provider_chat_id,
            "You won't receive messages from us unless you write to us first. Reply START to opt back in.",
        )
        return None
    if keyword in START_WORDS:
        state.opted_in, state.opt_in_source = True, "customer_keyword_start"
        state.opted_in_at, state.opted_out_at = datetime.utcnow(), None
        await session.commit()
        await provider.send_message(
            token, participant.provider_chat_id, "Thanks, you're subscribed to our updates again."
        )
        return None
    if not consume_context:
        return text
    pending = state.pending_agent_context.strip()
    state.pending_agent_context = ""
    if pending:
        return (
            "[Messages the business sent this customer before this reply]\n"
            f"{pending}\n[Customer's reply]\n{text}"
        )
    return text


# --- outbound side --------------------------------------------------------------------


async def send_outbound(
    session: AsyncSession,
    connection: ChannelConnection,
    phone_raw: str,
    *,
    text: str | None = None,
    template: TemplateSpec | None = None,
    context_note: str = "",
    display_name: str = "",
) -> dict[str, Any]:
    """Send one business-initiated message if policy allows it, and record it."""
    if bool(text) == bool(template):
        raise OutboundError("bad_request", "send exactly one of text or template", 422)
    if connection.provider != "whatsapp" or not connection.enabled:
        raise OutboundError("channel_unavailable", "WhatsApp is not connected for this business")
    phone = normalize_phone(phone_raw)
    state = await get_state(session, connection.id, phone)
    assert state is not None
    if display_name and not state.display_name:
        state.display_name = display_name

    if state.opted_out_at is not None and not state.opted_in:
        raise OutboundError("opted_out", "this customer opted out (STOP); they must message you first")
    in_window = window_open(state)
    if text and not in_window:
        raise OutboundError(
            "outside_window",
            "more than 24 hours since the customer last wrote; send an approved template instead",
        )
    if template and not in_window and not state.opted_in:
        raise OutboundError("no_opt_in", "no opt-in recorded for this customer; record consent first")

    participant, conversation = await _ensure_participant(session, connection, phone, state.display_name)
    provider = get_provider(connection.provider)
    token = decrypt_credential(connection.credential_encrypted)
    delivery = ChannelDelivery(
        connection_id=connection.id,
        participant_id=participant.id,
        kind="outbound_template" if template else "outbound_text",
    )
    session.add(delivery)
    try:
        if template:
            transport, credential = provider._transport(token)  # noqa: SLF001
            if not hasattr(transport, "send_template"):
                raise OutboundError("unsupported", "templates need the official WhatsApp Cloud API")
            components = (
                [{"type": "body", "parameters": [{"type": "text", "text": p} for p in template.body_params]}]
                if template.body_params
                else None
            )
            message_id = await transport.send_template(
                credential, phone, template.name, template.language, components
            )
            shown = context_note or (
                f"(template '{template.name}' with values: {', '.join(template.body_params) or 'none'})"
            )
        else:
            message_id = await provider.send_message(token, participant.provider_chat_id, text or "")
            shown = text or ""
    except OutboundError:
        raise
    except Exception as exc:  # noqa: BLE001 - record and surface a provider failure
        delivery.status, delivery.last_error = "failed", str(exc)[:500]
        await session.commit()
        log.warning("outbound_send_failed", connection_id=connection.id, error=type(exc).__name__)
        raise OutboundError("provider_error", str(exc)[:300], 502) from exc

    now = datetime.utcnow()
    delivery.status, delivery.provider_message_id, delivery.sent_at = "sent", message_id or "", now
    delivery.message_text = shown
    line = f"- {now:%Y-%m-%d %H:%M} UTC: {shown}"
    state.pending_agent_context = (f"{state.pending_agent_context}\n{line}".strip())[-_MAX_PENDING_CONTEXT:]
    await record_chat_message(
        session, session_id=conversation.session_id, role="agent", text=f"[Sent by business] {shown}"
    )
    await session.commit()
    return {
        "status": "sent",
        "message_id": message_id,
        "kind": delivery.kind,
        "phone": phone,
        "window_open": in_window,
    }


async def _ensure_participant(
    session: AsyncSession, connection: ChannelConnection, phone: str, display_name: str
) -> tuple[ChannelParticipant, ChannelConversation]:
    """Reuse the customer's thread, or create one so their reply lands in it."""
    from src.channels.dispatch import _conversation, _new_conversation  # avoid import cycle

    participant = (
        await session.execute(
            select(ChannelParticipant).where(
                ChannelParticipant.connection_id == connection.id,
                ChannelParticipant.provider_user_id == phone,
            )
        )
    ).scalar_one_or_none()
    if participant is None:
        participant = ChannelParticipant(
            connection_id=connection.id,
            provider_user_id=phone,
            provider_chat_id=phone,
            display_name=display_name,
        )
        session.add(participant)
        await session.flush()
        conversation = await _new_conversation(session, connection, participant)
    else:
        conversation = await _conversation(session, connection, participant)
    return participant, conversation
