"""App reply stream for POST /engine/bots/{id}/chat/stream (chatbotAI #107).

The harness turn stream (token / tool_call / interrupt / done / error ...) is
translated into the three events the Torri app reads: delta, done, error.
Inputs are built with the harness's own SSE encoder, so they are byte-for-byte
what stream_turn() sends.
"""

from __future__ import annotations

import json
from typing import Any

from src.api.chat.app_stream import app_stream_events
from src.api.chat.sse import begin_stream, sse_line
from src.schemas.sse_events import (
    DoneEvent,
    ErrorEvent,
    InterruptActionRequest,
    InterruptEvent,
    PausedEvent,
    TokenEvent,
)

TIMELINE = [{"kind": "tool", "tool": "search_knowledge_base", "status": "done"}]


async def _timeline() -> list[dict[str, Any]]:
    return TIMELINE


def _token(text: str) -> str:
    return sse_line(TokenEvent(text=text))


def _done(reply: str) -> str:
    return sse_line(
        DoneEvent(
            reply=reply, session_id="s1", domain="gym", content_blocks=[], user_message_id="m1"
        )
    )


async def _lines(*lines: str):
    begin_stream()
    for line in lines:
        yield line


async def _events(*lines: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    async for frame in app_stream_events(_lines(*lines), session_id="s1", load_timeline=_timeline):
        assert frame.startswith("data: ") and frame.endswith("\n\n"), frame
        out.append(json.loads(frame[len("data: ") : -2]))
    return out


async def test_tokens_become_deltas_in_order_then_done() -> None:
    events = await _events(
        _token("Hi Sam, "), _token("we open at 9."), _done("Hi Sam, we open at 9.")
    )
    assert events == [
        {"type": "delta", "text": "Hi Sam, "},
        {"type": "delta", "text": "we open at 9."},
        {
            "type": "done",
            "reply": "Hi Sam, we open at 9.",
            "pending_actions": [],
            "timeline": TIMELINE,
            "session_id": "s1",
        },
    ]


async def test_approval_pause_streams_text_then_reports_pending_actions() -> None:
    interrupt = sse_line(
        InterruptEvent(
            action_requests=[
                InterruptActionRequest(
                    name="create_booking",
                    args={"dateTime": "2026-12-20T18:00:00"},
                    description="Book Sam in",
                    allowed_decisions=["approve", "reject"],
                )
            ]
        )
    )
    events = await _events(_token("Let me check that slot."), interrupt, _done(""))
    assert events == [
        {"type": "delta", "text": "Let me check that slot."},
        {
            "type": "done",
            "reply": "Let me check that slot.",
            "pending_actions": [
                {
                    "name": "create_booking",
                    "args": {"dateTime": "2026-12-20T18:00:00"},
                    "description": "Book Sam in",
                    "allowed_decisions": ["approve", "reject"],
                }
            ],
            "timeline": TIMELINE,
            "session_id": "s1",
        },
    ]


async def test_final_reply_that_was_not_streamed_is_sent_as_a_last_delta() -> None:
    # e.g. a terminal tool failure: the harness answers with a friendly
    # sentence in `done` that never went out as tokens.
    events = await _events(
        _token("Let me check that."), _done("Sorry, I couldn't reach the booking system.")
    )
    deltas = [e["text"] for e in events if e["type"] == "delta"]
    assert deltas == ["Let me check that.", "\n\nSorry, I couldn't reach the booking system."]
    assert events[-1]["type"] == "done"
    assert (
        events[-1]["reply"] == "Let me check that.\n\nSorry, I couldn't reach the booking system."
    )


async def test_reply_already_streamed_is_not_sent_twice() -> None:
    # The lead agent said something before delegating; `done` carries only its
    # last message, which already went out as tokens.
    events = await _events(_token("One sec. "), _token("We open at 9."), _done("We open at 9."))
    assert [e["text"] for e in events if e["type"] == "delta"] == ["One sec. ", "We open at 9."]
    assert events[-1]["reply"] == "One sec. We open at 9."


async def test_fast_answer_with_no_tokens_is_sent_as_one_delta() -> None:
    events = await _events(_done("We open at 9."))
    assert events[0] == {"type": "delta", "text": "We open at 9."}
    assert events[-1]["reply"] == "We open at 9."


async def test_failure_after_deltas_ends_with_an_error_event() -> None:
    error = sse_line(
        ErrorEvent(message="The assistant is temporarily unavailable.", correlation_id="c1")
    )
    events = await _events(_token("We open "), error, _token("never sent"))
    assert events == [
        {"type": "delta", "text": "We open "},
        {
            "type": "error",
            "message": "The assistant is temporarily unavailable.",
            "correlation_id": "c1",
        },
    ]


async def test_stream_that_stops_without_done_ends_with_an_error_event() -> None:
    events = await _events(_token("We open "))
    assert events[0] == {"type": "delta", "text": "We open "}
    assert [e["type"] for e in events] == ["delta", "error"]


async def test_crash_while_streaming_ends_with_an_error_event() -> None:
    async def crashing():
        begin_stream()
        yield _token("We open ")
        raise RuntimeError("model provider dropped the connection")

    events = [
        json.loads(f[len("data: ") : -2])
        async for f in app_stream_events(crashing(), session_id="s1", load_timeline=_timeline)
    ]
    assert [e["type"] for e in events] == ["delta", "error"]
    assert "provider" not in events[-1]["message"]  # internals stay in the server log
    assert events[-1]["correlation_id"]  # ...under this id


def _model_token(
    text: str, namespace: str, run_id: str = "r1", tool_call: bool = False
) -> dict[str, Any]:
    from langchain_core.messages import AIMessageChunk

    chunks = [{"name": "search_knowledge_base", "args": "", "id": "t1", "index": 0}]
    return {
        "event": "on_chat_model_stream",
        "run_id": run_id,
        "data": {"chunk": AIMessageChunk(content=text, tool_call_chunks=chunks if tool_call else [])},
        "metadata": {"langgraph_checkpoint_ns": namespace},
    }


def _model_end(namespace: str, run_id: str = "r1", tool_call: bool = False) -> dict[str, Any]:
    from langchain_core.messages import AIMessage

    calls = [{"name": "search_knowledge_base", "args": {}, "id": "t1"}] if tool_call else []
    return {
        "event": "on_chat_model_end",
        "run_id": run_id,
        "data": {"output": AIMessage(content="", tool_calls=calls)},
        "metadata": {"langgraph_checkpoint_ns": namespace},
    }


def _texts(lines: list[str]) -> list[str]:
    return [json.loads(line.split("data: ", 1)[1])["text"] for line in lines]


def test_text_before_a_tool_call_never_reaches_the_customer() -> None:
    from src.api.chat.stream_state import HOLD_CHARS, StreamTurnState

    state = StreamTurnState(plan=None, domain="hotel", session_id="s1")
    begin_stream()
    long_answer = "Check-out is at 11:00 AM. " * (HOLD_CHARS // 20)
    lines = [
        # call 1: a preamble, then the search
        *state.consume(_model_token("Let me check that for you. ", "model:1", "r1")),
        *state.consume(_model_token("One moment please.", "model:1", "r1")),
        *state.consume(_model_token("", "model:1", "r1", tool_call=True)),
        *state.consume(_model_end("model:1", "r1", tool_call=True)),
        # call 2: the answer, streamed once it is clearly not a preamble
        *state.consume(_model_token(long_answer, "model:2", "r2")),
        *state.consume(_model_token(" Late check-out costs $25.", "model:2", "r2")),
        *state.consume(_model_end("model:2", "r2")),
    ]
    assert "".join(_texts(lines)) == long_answer + " Late check-out costs $25."
    assert state.partial_reply == long_answer + " Late check-out costs $25."


def test_only_the_lead_agents_own_model_calls_become_reply_tokens() -> None:
    from src.api.chat.stream_state import StreamTurnState

    state = StreamTurnState(plan=None, domain="gym", session_id="s1")
    begin_stream()
    lines = [
        *state.consume(_model_token("We open at 9.", "model:1a")),
        # a tool that calls a model itself (e.g. summarize_text)
        *state.consume(_model_token("SUMMARY OF TOOL INPUT", "tools:2b")),
        # the summarization middleware compacting history
        *state.consume(
            _model_token("SUMMARY OF HISTORY", "SummarizationMiddleware.before_model:3c")
        ),
        # a specialist the lead agent delegated to
        *state.consume(_model_token("specialist notes", "tools:4d|model:5e")),
        # a short answer is sent when its model call ends without a tool call
        *state.consume(_model_end("model:1a")),
    ]
    assert _texts(lines) == ["We open at 9."]


async def test_paused_turn_ends_with_the_text_so_far_like_chat() -> None:
    paused = sse_line(
        PausedEvent(session_id="s1", domain="gym", reply_so_far="We open ", user_message_id="m1")
    )
    events = await _events(_token("We open "), paused)
    assert events == [
        {"type": "delta", "text": "We open "},
        {
            "type": "done",
            "reply": "We open ",
            "pending_actions": [],
            "timeline": TIMELINE,
            "session_id": "s1",
        },
    ]
