"""Stable SSE encoding for the public Harness chat contract."""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import uuid4

if TYPE_CHECKING:
    from src.schemas.sse_events import SseEvent


@dataclass
class StreamEnvelope:
    turn_id: str
    sequence: int = 0


_stream_envelope: ContextVar[StreamEnvelope | None] = ContextVar("stream_envelope", default=None)


def begin_stream() -> None:
    _stream_envelope.set(StreamEnvelope(turn_id=str(uuid4())))


def sse_line(event: SseEvent) -> str:
    """Attach delivery metadata so reconnecting clients can de-duplicate frames."""
    envelope = _stream_envelope.get()
    if envelope is not None:
        envelope.sequence += 1
        terminal_state = {"done": "completed", "error": "failed", "paused": "paused"}.get(
            event.type
        )
        event = event.model_copy(
            update={
                "event_id": f"{envelope.turn_id}:{envelope.sequence}",
                "turn_id": envelope.turn_id,
                "sequence": envelope.sequence,
                "timestamp": datetime.now(UTC).isoformat(),
                "terminal_state": terminal_state,
            }
        )
    return f"event: {event.type}\ndata: {event.model_dump_json()}\n\n"
