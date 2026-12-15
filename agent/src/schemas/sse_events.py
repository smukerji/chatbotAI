"""The harness's own SSE event schema for POST /chat's streaming mode — a
small, stable set of event types translated internally from whatever
LangGraph/deepagents actually emits via astream_events, so the public
contract (what apps/web receives) doesn't change when LangGraph's internal
event names/shapes change across versions.

Wire format: each event is `event: <type>\\ndata: <json>\\n\\n`, `<type>`
being one of the `type` literals below (see src/api/routes/chat.py's
_sse_line for the actual encoding).
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel

from src.schemas.content_blocks import ContentBlock


class StreamEvent(BaseModel):
    """Delivery metadata shared by every public chat stream event.

    IDs and monotonic sequence numbers make repeated frames harmless to a
    reconnecting browser. `terminal_state` is present only on the final event
    for a turn, so clients never have to infer completion from a closed TCP
    connection.
    """

    event_id: str = ""
    turn_id: str = ""
    sequence: int = 0
    timestamp: str = ""
    terminal_state: Literal["completed", "failed", "paused"] | None = None


class TokenEvent(StreamEvent):
    type: Literal["token"] = "token"
    text: str


class ToolCallEvent(StreamEvent):
    type: Literal["tool_call"] = "tool_call"
    id: str
    """LangChain's run_id for this tool call — stable across its on_tool_start
    and the matching ToolResultEvent, so the client can update one row in
    place instead of only learning final status in bulk at turn end."""
    name: str
    args: dict[str, Any]


class ToolResultEvent(StreamEvent):
    type: Literal["tool_result"] = "tool_result"
    id: str
    """Matches the ToolCallEvent.id this result belongs to."""
    status: Literal["success", "failed"]
    output: str | None = None
    error: str | None = None


class InterruptActionRequest(BaseModel):
    name: str
    args: dict[str, Any]
    description: str | None = None
    allowed_decisions: list[str] = []
    """Which resume decision types ("approve"/"edit"/"reject"/"respond") are
    actually valid for this specific pending action — from LangGraph's own
    ReviewConfig.allowed_decisions. Without this, a client can't know which
    buttons to render; not every interrupt necessarily allows all four."""


class InterruptEvent(StreamEvent):
    type: Literal["interrupt"] = "interrupt"
    action_requests: list[InterruptActionRequest]
    """What's pending human review — surfaced so the client can render an
    approve/reject/edit UI. The client resumes via a follow-up POST /chat
    with `resume` set (see ChatRequest.resume), on the same session_id."""


class ThinkingEvent(StreamEvent):
    type: Literal["thinking"] = "thinking"
    subagent_name: str
    """Which subagent deepagents' task tool is delegating to (e.g.
    "booking-mutation-agent") — surfaced so the client can show live
    progress ("Booking Mutation Agent is working...") instead of only a
    collapsed tool-call summary after the whole turn finishes."""
    text: str
    """The task description handed to the subagent — the closest thing to
    a visible "reasoning step" this harness has today, since neither
    Anthropic extended-thinking nor OpenAI reasoning-summary content is
    captured from the model stream (see chat.py's on_chat_model_stream
    handling, which only reads chunk.content)."""
    status: Literal["running", "complete"]


class PlanEvent(StreamEvent):
    """User-facing execution-plan state; never carries model reasoning."""

    type: Literal["plan"] = "plan"
    plan: dict[str, Any]


class ContentBlockEvent(StreamEvent):
    type: Literal["content_block"] = "content_block"
    block: ContentBlock


class DoneEvent(StreamEvent):
    type: Literal["done"] = "done"
    reply: str
    session_id: str
    domain: str
    content_blocks: list[ContentBlock]
    user_message_id: str
    """The real ChatMessage.id the backend persisted for this turn's user
    message — the frontend sends its own placeholder id when it optimistically
    renders the outgoing message, so it must swap in this real id once the
    turn completes, or a later edit of that message 404s (the placeholder id
    matches no row)."""


class ErrorEvent(StreamEvent):
    type: Literal["error"] = "error"
    message: str
    correlation_id: str
    """Matches the id in the server-side log line for this failure — quote
    it in a support request so the real exception can be found without
    exposing it to the client directly."""


class PausedEvent(StreamEvent):
    type: Literal["paused"] = "paused"
    session_id: str
    domain: str
    reply_so_far: str
    """Whatever text had already streamed to the client before the pause
    landed — also exactly what got persisted to this turn's ChatMessage row
    (see chat.py's _stream_turn CancelledError handling), so the client can
    keep showing it as the message body while awaiting resume."""
    user_message_id: str


SseEvent = (
    TokenEvent
    | ToolCallEvent
    | ToolResultEvent
    | ThinkingEvent
    | PlanEvent
    | InterruptEvent
    | ContentBlockEvent
    | DoneEvent
    | ErrorEvent
    | PausedEvent
)
