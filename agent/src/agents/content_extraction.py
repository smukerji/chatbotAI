"""Derive structured content blocks (src/schemas/content_blocks.py) from a
completed turn's ToolMessages — never from model-generated free text, so a
block's data is exactly what a tool actually returned, not something the
model could hallucinate into a block shape.

Booking-specific today (create_booking/update_booking/get_booking_detail ->
BookingCardBlock) since clinic is the only live domain; a future domain
needing its own block types adds a case here rather than this becoming a
per-domain plugin hook — kept simple until a second domain actually needs
one, per this codebase's own no-speculative-abstraction convention.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from langchain_core.messages import ToolMessage

from src.schemas.content_blocks import BookingCardBlock, ContentBlock

if TYPE_CHECKING:
    from langchain_core.messages import BaseMessage

_BOOKING_TOOLS = frozenset({"create_booking", "update_booking", "get_booking_detail"})


def _parse_tool_content(content: object) -> dict[str, Any] | None:
    if isinstance(content, dict):
        return content
    if isinstance(content, str):
        try:
            parsed = json.loads(content)
        except json.JSONDecodeError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def _booking_id(data: dict[str, Any]) -> str | None:
    for key in ("bookingId", "id"):
        value = data.get(key)
        if value is not None:
            return str(value)
    return None


def extract_content_blocks(messages: list[BaseMessage]) -> list[ContentBlock]:
    """One BookingCardBlock per successful booking-mutation/lookup tool call
    in this turn, in the order they occurred. A tool result that isn't a
    parseable object, or has no identifiable booking id, is skipped rather
    than guessed at."""
    blocks: list[ContentBlock] = []
    for message in messages:
        if not isinstance(message, ToolMessage) or message.name not in _BOOKING_TOOLS:
            continue
        data = _parse_tool_content(message.content)
        if data is None:
            continue
        booking_id = _booking_id(data)
        if booking_id is None:
            continue
        blocks.append(
            BookingCardBlock(
                booking_id=booking_id,
                status=data.get("bookingStatus") or data.get("status"),
                data=data,
            )
        )
    return blocks
