"""Reply stream for the Torri app (POST /engine/bots/{id}/chat/stream).

The harness turn stream (stream_turn: token, tool_call, interrupt, done, error,
...) is translated into the three events the Torri app reads, each sent as
``data: <json>\\n\\n``:

- ``{"type": "delta", "text": ...}``: user-facing reply text only, in order.
- ``{"type": "done", "reply": ..., "pending_actions": [...], "timeline": [...]}``:
  the same fields and shapes as POST /chat returns.
- ``{"type": "error", "message": ...}``: the turn failed; the stream ends.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import structlog

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Awaitable, Callable


log = structlog.get_logger(__name__)

UNAVAILABLE = "The assistant is temporarily unavailable. Please try again."


def _frame(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event)}\n\n"


def _payloads(chunk: str) -> list[dict[str, Any]]:
    return [
        json.loads(line[len("data:") :].strip())
        for line in chunk.split("\n")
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
    lines: AsyncIterator[str],
    *,
    timeline: Callable[[], Awaitable[list[dict[str, Any]]]],
) -> AsyncIterator[str]:
    """Translate one harness turn stream into the app's delta/done/error events.

    ``timeline`` is called once, after the turn has finished and been saved,
    to read the turn's step timeline (the same one POST /chat returns)."""
    sent: list[str] = []
    pending: list[dict[str, Any]] = []
    try:
        async for chunk in lines:
            for payload in _payloads(chunk):
                kind = payload.get("type")
                if kind == "token":
                    text = str(payload.get("text") or "")
                    sent.append(text)
                    yield _frame({"type": "delta", "text": text})
                elif kind == "interrupt":
                    pending = list(payload.get("action_requests") or [])
                elif kind == "error":
                    yield _frame(
                        {"type": "error", "message": str(payload.get("message") or UNAVAILABLE)}
                    )
                    return
                elif kind == "done":
                    rest = _unsent_tail("".join(sent), str(payload.get("reply") or ""))
                    if rest:
                        sent.append(rest)
                        yield _frame({"type": "delta", "text": rest})
                    yield _frame(
                        {
                            "type": "done",
                            "reply": "".join(sent),
                            "pending_actions": pending,
                            "timeline": await timeline(),
                        }
                    )
                    return
    except Exception:
        log.exception("app_stream_failed", correlation_id=str(uuid4()))
    finally:
        # Stop the harness stream (and the agent task behind it) as soon as
        # the app's stream is over, instead of when it is garbage collected.
        aclose = getattr(lines, "aclose", None)
        if aclose is not None:
            await aclose()
    # Crashed, or ended without a result (e.g. the turn was paused): the app
    # must still see the turn end, with the text already sent left as it is.
    yield _frame({"type": "error", "message": UNAVAILABLE})
