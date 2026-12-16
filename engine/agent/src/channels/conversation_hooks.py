"""Business-neutral hooks a channel turn calls around the agent.

- ``prepare_inbound``: shape the text the agent sees (channel marker on the first
  message, business-sent context, and the staff handover note after a takeover).
- ``conversation_handled_by_human``: True while a person on the business side has the
  chat (the agent must stay silent); a forgotten takeover times out back to the agent.
- ``note_customer_during_takeover``: keep the transcript and handover note complete
  while the agent is silent.
- ``record_agent_reply``: bookkeeping for "waiting customer" flags.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import select

from src.agents.session_tracking import record_chat_message
from src.channels.takeover import (
    HUMAN,
    consume_handoff,
    hand_back,
    note,
    should_auto_hand_back,
)
from src.core.config import get_channel_settings
from src.models.channel import ChannelConversation

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.models.channel import ChannelConnection, ChannelParticipant


async def _conversation(
    session: AsyncSession, connection: ChannelConnection, participant: ChannelParticipant
) -> ChannelConversation | None:
    return (
        await session.execute(
            select(ChannelConversation).where(
                ChannelConversation.connection_id == connection.id,
                ChannelConversation.participant_id == participant.id,
            )
        )
    ).scalar_one_or_none()


async def prepare_inbound(
    session: AsyncSession,
    *,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    text: str,
    is_first_message: bool,
) -> str | None:
    """Return the text the agent should see, or ``None`` when the message was fully
    handled here (e.g. a STOP/START keyword) and the agent must not run."""
    from src.channels.outbound import on_customer_message  # avoid import cycle

    shaped = await on_customer_message(session, connection, participant, text)
    if shaped is None:
        return None
    conversation = await _conversation(session, connection, participant)
    handoff = consume_handoff(conversation) if conversation is not None else ""
    if handoff:
        shaped = f"{handoff}\n[Customer's new message]\n{shaped}"
    if not is_first_message:
        return shaped
    # One short line on the first turn so the agent knows the channel without
    # asking; later turns rely on the thread history.
    return f"[channel: {connection.provider}]\n{shaped}"


async def conversation_handled_by_human(
    session: AsyncSession,
    *,
    connection: ChannelConnection,
    participant: ChannelParticipant,
) -> bool:
    conversation = await _conversation(session, connection, participant)
    if conversation is None or conversation.handled_by != HUMAN:
        return False
    if should_auto_hand_back(conversation, get_channel_settings().TAKEOVER_IDLE_HOURS):
        hand_back(conversation)
        return False
    return True


async def note_customer_during_takeover(
    session: AsyncSession,
    *,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    text: str,
) -> None:
    """Save the customer's message while a person handles the chat (the agent, which
    normally saves it, is not running) and add it to the handover note."""
    from src.channels.outbound import on_customer_message  # avoid import cycle

    # Window tracking + STOP/START still apply during a takeover.
    if await on_customer_message(session, connection, participant, text, consume_context=False) is None:
        return
    conversation = await _conversation(session, connection, participant)
    if conversation is None:
        return
    await record_chat_message(session, session_id=conversation.session_id, role="user", text=text)
    note(conversation, "Customer", text)


async def record_agent_reply(
    session: AsyncSession,
    *,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    text: str,
) -> None:
    del text
    conversation = await _conversation(session, connection, participant)
    if conversation is not None:
        conversation.last_agent_reply_at = datetime.utcnow()
