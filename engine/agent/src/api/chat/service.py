"""Application service for internal, public, and owner chat execution."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, Protocol

import structlog
from fastapi import HTTPException, Request, status
from fastapi.responses import StreamingResponse  # noqa: TC002 - FastAPI return annotation
from sqlalchemy import select

from src.agents.session_tracking import record_chat_message
from src.agents.turn import NoResumePendingError, PendingHumanReviewError
from src.api.chat.exceptions import ChatTurnAwaitingApproval
from src.api.chat.streaming import start_chat_stream, start_fast_chat_stream, stream_turn
from src.api.chat.turn_setup import PreparedChatTurn, TurnModel, prepare_published_chat_turn
from src.domains.loader import register_db_domain
from src.domains.registry import UnknownDomainError, domain_registry
from src.models.domain import Domain
from src.schemas.chat import ChatResponse

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from sqlalchemy.ext.asyncio import AsyncSession

    from src.agents.runtime import AgentRuntime
    from src.schemas.chat import ChatRequest
    from src.schemas.content_blocks import ContentBlock


log = structlog.get_logger(__name__)


class ChatActor(Protocol):
    id: str

    def can_administer(self, domain: str) -> bool: ...


async def handle_domain_chat(
    request: ChatRequest,
    http_request: Request,
    actor: ChatActor,
    session: AsyncSession,
) -> ChatResponse | StreamingResponse:
    """Authorize and run one published-domain turn without depending on a route."""
    runtime: AgentRuntime = http_request.app.state.agent_runtime
    try:
        return await run_domain_chat(request, actor=actor, session=session, runtime=runtime)
    except ChatTurnAwaitingApproval as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


async def run_domain_chat(
    request: ChatRequest,
    *,
    actor: ChatActor,
    session: AsyncSession,
    runtime: AgentRuntime,
    snapshot_override: dict[str, Any] | None = None,
    revision_override: int | None = None,
    turn_model: TurnModel | None = None,
) -> ChatResponse | StreamingResponse:
    """Run one transport-neutral published-domain turn.

    HTTP, public chat, and provider workers share this entry point. Keeping it
    free of FastAPI request objects prevents channel workers from invoking a
    route internally and guarantees the same skills, graph, and revision flow.
    """
    if not actor.can_administer(request.domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="not authorized for this domain"
        )
    domain = (
        await session.execute(select(Domain).where(Domain.name == request.domain))
    ).scalar_one_or_none()
    if domain is not None and domain.paused_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="this assistant is currently paused"
        )
    if domain is not None:
        try:
            domain_registry.resolve(request.domain)
        except UnknownDomainError:
            # Redis Pub/Sub normally brings every worker's registry up to date.
            # If this worker restarted or missed that notification, the durable
            # Domain row we just read is enough to repair its local cache before
            # any chat state is written or the turn is executed.
            register_db_domain(domain)
    try:
        prepared = await prepare_published_chat_turn(
            request,
            user_id=actor.id,
            session=session,
            runtime=runtime,
            snapshot_override=snapshot_override,
            revision_override=revision_override,
            turn_model=turn_model,
        )
    except UnknownDomainError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except NoResumePendingError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PendingHumanReviewError as exc:
        raise ChatTurnAwaitingApproval(str(exc), action_requests=exc.action_requests) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await execute_prepared_chat_turn(
        request,
        prepared,
        runtime=runtime,
        session=session,
    )


async def execute_prepared_chat_turn(
    request: ChatRequest,
    prepared: PreparedChatTurn,
    *,
    runtime: AgentRuntime,
    session: AsyncSession,
) -> ChatResponse | StreamingResponse:
    """Execute already-authorized work for every chat entry point."""
    if prepared.fast_execution is not None:
        if request.stream:
            return start_fast_chat_stream(
                prepared.fast_execution,
                domain=request.domain,
                session_id=prepared.session_id,
                db_session=session,
                user_message_id=prepared.user_message_id,
            )
        await _persist_reply(
            session,
            prepared.session_id,
            request.domain,
            prepared.fast_execution.reply,
        )
        return ChatResponse(
            reply=prepared.fast_execution.reply,
            session_id=prepared.session_id,
            domain=request.domain,
            content_blocks=[],
            execution=prepared.fast_execution.public_metadata(),
        )

    if prepared.agent is None or prepared.context is None:
        raise RuntimeError("Prepared chat turn has no execution path")
    if request.stream:
        return start_chat_stream(
            prepared.agent,
            prepared.context,
            domain=request.domain,
            session_id=prepared.session_id,
            db_session=session,
            user_message_id=prepared.user_message_id,
            runtime=runtime,
            execution_plan=prepared.execution_plan,
        )
    # Every non-streamed turn runs through the same traced stream the SSE path
    # uses, so the response and the stored agent message carry the full step
    # timeline (delegations + nested specialist tool calls), not just the reply.
    (
        reply,
        content_blocks,
        had_interrupt,
        interrupt_requests,
        tool_calls,
    ) = await _drain_traced_stream(
        stream_turn(
            prepared.agent,
            prepared.context,
            domain=request.domain,
            session_id=prepared.session_id,
            db_session=session,
            user_message_id=prepared.user_message_id,
            execution_plan=prepared.execution_plan,
        )
    )
    if had_interrupt and not reply:
        pending = ", ".join(item.get("name", "?") for item in interrupt_requests)
        reply = f"Awaiting confirmation for: {pending}"
    return ChatResponse(
        reply=reply,
        session_id=prepared.session_id,
        domain=request.domain,
        content_blocks=content_blocks,
        tool_calls=tool_calls if request.debug else None,
        timeline=await latest_timeline(session, prepared.session_id),
        pending_actions=interrupt_requests if had_interrupt else None,
    )


async def latest_timeline(session: AsyncSession, session_id: str) -> list[dict[str, Any]]:
    from sqlalchemy import select

    from src.agents.timeline import build_timeline
    from src.models.chat_message import ChatMessage

    row = (
        await session.execute(
            select(ChatMessage)
            .where(ChatMessage.session_id == session_id, ChatMessage.role == "agent")
            .order_by(ChatMessage.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    return build_timeline(row.thinking_steps, row.tool_calls) if row is not None else []


async def pause_chat_turn(
    session_id: str, *, actor: ChatActor, runtime: AgentRuntime, session: AsyncSession
) -> dict[str, bool]:
    """Cancel an active turn only when the actor owns its stored session."""
    from src.models.chat_session import ChatSession

    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None:
        raise HTTPException(status_code=404, detail=f"no session {session_id!r}")
    if not actor.can_administer(chat_session.domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="not authorized for this domain"
        )
    return {"paused": await runtime.request_pause(session_id)}


async def _persist_reply(session: AsyncSession, session_id: str, domain: str, reply: str) -> None:
    try:
        await record_chat_message(
            session,
            session_id=session_id,
            role="agent",
            text=reply,
            thinking_steps=[],
            tool_calls=None,
        )
    except Exception:
        # A provider may have produced a valid reply even when its history store is unavailable.
        log.exception("chat_message_persist_failed", domain=domain, session_id=session_id)


async def _drain_traced_stream(
    lines: AsyncIterator[str],
) -> tuple[str, list[ContentBlock], bool, list[dict[str, Any]], list[dict[str, Any]]]:
    """Collect one stream_turn() SSE line sequence into a plain result instead
    of forwarding it over the wire. tool_calls carries every tool_call/
    tool_result/thinking event verbatim (see src/schemas/sse_events.py) —
    debug use only, see ChatRequest.debug. stream_turn already persists the
    reply/tool trace itself, so the caller doesn't need to call
    _persist_reply for this path."""
    reply = ""
    content_blocks: list[ContentBlock] = []
    had_interrupt = False
    interrupt_requests: list[dict[str, Any]] = []
    tool_calls: list[dict[str, Any]] = []
    async for chunk in lines:
        for line in chunk.split("\n"):
            if not line.startswith("data:"):
                continue
            payload = json.loads(line[len("data:") :].strip())
            event_type = payload.get("type")
            if event_type in ("tool_call", "tool_result", "thinking"):
                tool_calls.append(payload)
            elif event_type == "interrupt":
                had_interrupt = True
                interrupt_requests = payload.get("action_requests", [])
            elif event_type == "done":
                reply = payload.get("reply") or ""
                content_blocks = payload.get("content_blocks", [])
            elif event_type == "paused":
                reply = payload.get("reply_so_far") or ""
            elif event_type == "error":
                raise HTTPException(
                    status_code=502, detail=payload.get("message", "chat turn failed")
                )
    return reply, content_blocks, had_interrupt, interrupt_requests, tool_calls
