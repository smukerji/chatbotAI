"""Outbound policy: phone normalization and the 24-hour customer-service window."""

from datetime import datetime, timedelta

import pytest

from src.channels.outbound import (
    START_WORDS,
    STOP_WORDS,
    OutboundError,
    normalize_phone,
    window_closes_at,
    window_open,
)
from src.models.customer_messaging import CustomerMessagingState


def test_normalize_phone_keeps_digits_with_country_code():
    assert normalize_phone("+852 9123-4567") == "85291234567"
    assert normalize_phone("91 98765 43210") == "919876543210"


@pytest.mark.parametrize("bad", ["", "12345", "+1 (555)", "1" * 16])
def test_normalize_phone_rejects_bad_numbers(bad):
    with pytest.raises(OutboundError) as exc:
        normalize_phone(bad)
    assert exc.value.code == "invalid_phone"


def test_window_is_open_for_24_hours_after_customer_message():
    now = datetime(2026, 12, 7, 12, 0)
    state = CustomerMessagingState(connection_id="c", phone="1")
    assert not window_open(state, now)  # never wrote to us
    state.last_customer_message_at = now - timedelta(hours=23, minutes=59)
    assert window_open(state, now)
    state.last_customer_message_at = now - timedelta(hours=24)
    assert not window_open(state, now)
    assert window_closes_at(state) == now


def test_keywords_are_distinct():
    assert "STOP" in STOP_WORDS and "START" in START_WORDS
    assert not STOP_WORDS & START_WORDS
