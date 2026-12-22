"""Reply stream for the Torri app (POST /engine/bots/{id}/chat/stream).

The harness turn stream (stream_turn: token, tool_call, interrupt, done, error,
...) is translated into the three events the Torri app reads, each sent as
``data: <json>\\n\\n``:

- ``{"type": "delta", "text": ...}``: user-facing reply text only, in order.
- ``{"type": "done", "reply": ..., "pending_actions": [...], "timeline": [...],
  "session_id": ...}``: the same fields and shapes as POST /chat returns.
- ``{"type": "error", "message": ..., "correlation_id": ...}``: the turn
  failed; the stream ends. The id matches the server-side log line.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import structlog

from src.api.chat.errors import ASSISTANT_UNAVAILABLE

if TYPE_CHECKING:
    from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable


log = structlog.get_logger(__name__)


def _frame(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event)}\n\n"


def _sse_payloads(chunk: str | bytes | memoryview) -> list[dict[str, Any]]:
    """The JSON payloads in one chunk of the harness stream (one or more whole
    frames: stream_turn sends each frame as a single chunk)."""
    text = chunk if isinstance(chunk, str) else bytes(chunk).decode()
    return [
        json.loads(line[len("data:") :].strip())
        for line in text.split("\n")
        if line.startswith("data:")
    ]


def _unsent_tail(streamed: str, final: str) -> str:
    """The part of the harness's final reply the customer hasn't been sent yet.

    The final reply is usually already streamed: it is the lead agent's last
    message, and the stream may also hold what it said before delegating. It
    is not streamed when the harness writes it itself (a terminal tool failure
    answers with a friendly sentence) or answers without the model (fast
    path). Text already sent is never taken back, so the missing part is added
    at the end and `done.reply` stays equal to every delta joined."""
    if not final.strip() or streamed.rstrip().endswith(final.strip()):
        return ""
    if final.startswith(streamed):
        return final[len(streamed) :]
    return f"\n\n{final}" if streamed.strip() else final


async def app_stream_events(
    lines: AsyncIterable[str | bytes | memoryview],
    *,
    session_id: str,
    load_timeline: Callable[[], Awaitable[list[dict[str, Any]]]],
) -> AsyncIterator[str]:
    """Translate one harness turn stream into the app's delta/done/error events.

    ``load_timeline`` is called once, after the turn has finished and been
    saved, to read the turn's step timeline (the same one POST /chat returns)."""
    sent: list[str] = []
    pending: list[dict[str, Any]] = []
    try:
        async for chunk in lines:
            for payload in _sse_payloads(chunk):
                kind = payload.get("type")
                if kind == "token":
                    text = str(payload.get("text") or "")
                    sent.append(text)
                    yield _frame({"type": "delta", "text": text})
                elif kind == "interrupt":
                    pending = list(payload.get("action_requests") or [])
                elif kind == "error":
                    yield _frame(
                        {
                            "type": "error",
                            "message": str(payload.get("message") or ASSISTANT_UNAVAILABLE),
                            "correlation_id": payload.get("correlation_id") or str(uuid4()),
                        }
                    )
                    return
                elif kind in ("done", "paused"):
                    # paused: the turn was stopped part-way; like /chat, the
                    # reply is whatever had been written so far.
                    final = payload.get("reply") if kind == "done" else payload.get("reply_so_far")
                    rest = _unsent_tail("".join(sent), str(final or ""))
                    if rest:
                        sent.append(rest)
                        yield _frame({"type": "delta", "text": rest})
                    yield _frame(
                        {
                            "type": "done",
                            "reply": "".join(sent),
                            "pending_actions": pending,
                            "timeline": await load_timeline(),
                            "session_id": session_id,
                        }
                    )
                    return
        correlation_id = str(uuid4())
        log.error(
            "app_stream_ended_without_result", session_id=session_id, correlation_id=correlation_id
        )
    except Exception:
        correlation_id = str(uuid4())
        log.exception("app_stream_failed", session_id=session_id, correlation_id=correlation_id)
    finally:
        # Stop the harness stream (and the agent task behind it) as soon as
        # the app's stream is over, instead of when it is garbage collected.
        aclose = getattr(lines, "aclose", None)
        if aclose is not None:
            await aclose()
    # The app must still see the turn end, with the text already sent left as it is.
    yield _frame(
        {"type": "error", "message": ASSISTANT_UNAVAILABLE, "correlation_id": correlation_id}
    )


async def awaiting_approval_events(
    action_requests: list[dict[str, Any]], *, session_id: str
) -> AsyncIterator[str]:
    """The thread is still waiting on the owner's decision, so this message
    wasn't run: report the held actions as /chat does, with nothing to say."""
    yield _frame(
        {
            "type": "done",
            "reply": "",
            "pending_actions": action_requests,
            "timeline": [],
            "session_id": session_id,
        }
    )
