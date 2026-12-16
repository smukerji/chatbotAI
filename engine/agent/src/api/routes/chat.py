"""HTTP transport for the shared Harness chat application service."""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse  # noqa: TC002 - FastAPI return annotation

from src.api.chat.errors import (
    friendly_terminal_failure,
    invoke_with_transcript_recovery,
    is_terminal_tool_error,
    safe_tool_error,
    stream_events_with_transcript_recovery,
)
from src.api.chat.service import handle_domain_chat, pause_chat_turn
from src.api.chat.sse import sse_line
from src.api.chat.stream_state import is_root_model_event
from src.api.chat.streaming import stream_turn
from src.api.chat.turn_setup import behavior_prompt_from_snapshot
from src.api.deps import CurrentUser, SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.schemas.chat import ChatRequest, ChatResponse  # noqa: TC001 - FastAPI runtime annotations

router = APIRouter(prefix="/chat", tags=["chat"])

# Compatibility exports keep focused tests and downstream integrations stable
# while the route becomes a thin transport layer.
_behavior_prompt_from_snapshot = behavior_prompt_from_snapshot
_friendly_terminal_failure = friendly_terminal_failure
_invoke_with_transcript_recovery = invoke_with_transcript_recovery
_is_root_model_event = is_root_model_event
_is_terminal_tool_error = is_terminal_tool_error
_safe_tool_error = safe_tool_error
_sse_line = sse_line
_stream_events_with_transcript_recovery = stream_events_with_transcript_recovery
_stream_turn = stream_turn


@router.post(
    "", summary="Chat with the harness (domain-routed, optionally streamed)", response_model=None
)
async def chat(
    request: ChatRequest, http_request: Request, user: CurrentUser, db_session: SessionDep
) -> ChatResponse | StreamingResponse:
    return await handle_domain_chat(request, http_request, user, db_session)


@router.post("/{session_id}/pause", summary="Pause an in-flight streamed generation for session_id")
async def pause_chat(
    session_id: str, http_request: Request, user: CurrentUser, db_session: SessionDep
) -> dict[str, bool]:
    return await pause_chat_turn(
        session_id,
        actor=user,
        runtime=http_request.app.state.agent_runtime,
        session=db_session,
    )
