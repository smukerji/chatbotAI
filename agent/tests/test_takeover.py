"""Human takeover rules: who owns the chat, handover note, waiting flags."""

from datetime import datetime, timedelta

from src.api.routes.engine import _display_text
from src.channels.takeover import (
    AGENT,
    HUMAN,
    consume_handoff,
    hand_back,
    is_waiting,
    note,
    should_auto_hand_back,
    take_over,
)
from src.models.channel import ChannelConversation

NOW = datetime(2026, 12, 7, 12, 0)


def _conv(**kw) -> ChannelConversation:
    c = ChannelConversation(connection_id="c", participant_id="p", session_id="s")
    c.handled_by, c.handoff_context = AGENT, ""
    for k, v in kw.items():
        setattr(c, k, v)
    return c


def test_take_over_and_hand_back():
    c = _conv()
    take_over(c, "Priya", NOW)
    assert c.handled_by == HUMAN and c.taken_over_by == "Priya" and c.taken_over_at == NOW
    take_over(c, "Ravi", NOW + timedelta(minutes=5))  # second staff keeps original start
    assert c.taken_over_at == NOW and c.taken_over_by == "Ravi"
    hand_back(c)
    assert c.handled_by == AGENT and c.taken_over_by == "" and c.taken_over_at is None


def test_forgotten_takeover_returns_to_agent_after_idle_hours():
    c = _conv()
    take_over(c, "Priya", NOW)
    assert not should_auto_hand_back(c, 12, NOW + timedelta(hours=11))
    assert should_auto_hand_back(c, 12, NOW + timedelta(hours=12))
    assert not should_auto_hand_back(c, 0, NOW + timedelta(days=9))  # 0 = never
    assert not should_auto_hand_back(_conv(), 12, NOW + timedelta(days=9))  # agent-owned


def test_handover_note_is_shown_once():
    c = _conv()
    note(c, "Customer", "can I come at 6 instead?", NOW)
    note(c, "Staff (Priya)", "Yes, 6pm works, see you then", NOW)
    shown = consume_handoff(c)
    assert "Customer: can I come at 6 instead?" in shown
    assert "Staff (Priya): Yes, 6pm works" in shown
    assert shown.startswith("[While a staff member handled this chat")
    assert consume_handoff(c) == "" and c.handoff_context == ""


def test_waiting_flags():
    asked = NOW - timedelta(minutes=5)
    # agent-owned: waiting only after the unanswered threshold
    assert is_waiting(_conv(last_customer_message_at=asked), 120, NOW)
    assert not is_waiting(_conv(last_customer_message_at=NOW - timedelta(seconds=30)), 120, NOW)
    # answered after the question -> not waiting
    assert not is_waiting(_conv(last_customer_message_at=asked, last_agent_reply_at=NOW), 120, NOW)
    # a person owns it and has not answered -> waiting immediately
    c = _conv(last_customer_message_at=NOW - timedelta(seconds=10))
    take_over(c, "Priya", NOW - timedelta(minutes=1))
    assert is_waiting(c, 120, NOW)
    assert not is_waiting(_conv(), 120, NOW)


def test_inbox_hides_internal_context_lines():
    assert _display_text("[channel: whatsapp]\nhi there") == "hi there"
    assert _display_text("[While a staff...]\n- x\n[Customer's new message]\nthanks!") == "thanks!"
    assert _display_text("[Messages the business sent...]\n- y\n[Customer's reply]\nYES") == "YES"
    assert _display_text("plain") == "plain"
