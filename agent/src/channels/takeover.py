"""Human takeover of a channel conversation.

A person on the business side can take a chat over (the agent goes silent), reply
themselves, and hand it back. While a person has the chat:
- customer messages are still saved to the transcript (the agent normally saves them);
- what staff and customer say is kept as a handover note, shown to the agent once on
  its next turn so it continues from where staff left off;
- a forgotten takeover returns to the agent after ``TAKEOVER_IDLE_HOURS`` with no
  staff activity, so customers are never left unanswered indefinitely.

These helpers are pure (no I/O) so they are easy to test; routes and dispatch call them.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from src.models.channel import ChannelConversation

HUMAN = "human"
AGENT = "agent"
_MAX_HANDOFF_CHARS = 4000


def take_over(conversation: ChannelConversation, staff: str, now: datetime | None = None) -> None:
    now = now or datetime.utcnow()
    if conversation.handled_by != HUMAN:
        conversation.taken_over_at = now
    conversation.handled_by = HUMAN
    conversation.taken_over_by = staff[:255]
    conversation.last_staff_activity_at = now


def hand_back(conversation: ChannelConversation) -> None:
    conversation.handled_by = AGENT
    conversation.taken_over_by = ""
    conversation.taken_over_at = None


def should_auto_hand_back(
    conversation: ChannelConversation, idle_hours: float, now: datetime | None = None
) -> bool:
    if conversation.handled_by != HUMAN or idle_hours <= 0:
        return False
    last = conversation.last_staff_activity_at or conversation.taken_over_at
    return last is not None and (now or datetime.utcnow()) - last >= timedelta(hours=idle_hours)


def note(conversation: ChannelConversation, speaker: str, text: str, now: datetime | None = None) -> None:
    """Add one line to the handover note the agent will read on its next turn."""
    stamp = (now or datetime.utcnow()).strftime("%Y-%m-%d %H:%M")
    line = f"- {stamp} UTC {speaker}: {text.strip()}"
    combined = f"{conversation.handoff_context or ''}\n{line}".strip()
    conversation.handoff_context = combined[-_MAX_HANDOFF_CHARS:]


def consume_handoff(conversation: ChannelConversation) -> str:
    """Return and clear the handover note (agent sees it exactly once)."""
    text = (conversation.handoff_context or "").strip()
    conversation.handoff_context = ""
    if not text:
        return ""
    return (
        "[While a staff member handled this chat, this was said. Continue from here; "
        "do not repeat or contradict what staff told the customer.]\n" + text
    )


def is_waiting(
    conversation: ChannelConversation, unanswered_after_seconds: int, now: datetime | None = None
) -> bool:
    """True when the customer's last message has gone unanswered too long."""
    last_customer = conversation.last_customer_message_at
    if last_customer is None:
        return False
    replies = [
        t
        for t in (conversation.last_agent_reply_at, conversation.last_staff_activity_at)
        if t is not None
    ]
    if replies and max(replies) >= last_customer:
        return False
    if conversation.handled_by == HUMAN:
        return True  # a person owns it and has not answered yet
    return (now or datetime.utcnow()) - last_customer >= timedelta(seconds=unanswered_after_seconds)
