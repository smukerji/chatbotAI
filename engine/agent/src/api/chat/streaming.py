"""Cancellable SSE execution for prepared Harness chat turns."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import structlog
from fastapi.responses import StreamingResponse
from langgraph.errors import GraphInterrupt, GraphRecursionError

from src.agents.session_tracking import record_chat_message
from src.agents.turn import finalize_turn
from src.api.chat.errors import (
    friendly_terminal_failure,
    stream_events_with_transcript_recovery,
)
from src.api.chat.sse import begin_stream, sse_line
from src.api.chat.stream_state import StreamTurnState
from src.connectors.errors import NonRetryableToolError
from src.schemas.sse_events import (
    ContentBlockEvent,
    DoneEvent,
    ErrorEvent,
    InterruptActionRequest,
    InterruptEvent,
    PausedEvent,
)

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from sqlalchemy.ext.asyncio import AsyncSession

    from src.agents.runtime import AgentRuntime
    from src.agents.turn import TurnContext


log = structlog.get_logger(__name__)
_STREAM_DONE: Any = object()


async def _persist(
    session: AsyncSession,
    *,
    session_id: str,
    text: str,
    state: StreamTurnState,
) -> None:
    try:
        await record_chat_message(
            session,
            session_id=session_id,
            role="agent",
            text=text,
            thinking_steps=list(state.thinking.values()),
            tool_calls=list(state.tool_calls.values()),
            execution_plan=state.plan,
        )
    except Exception:
        log.exception("chat_message_persist_failed", session_id=session_id)


async def _run_stream_turn(
    queue: asyncio.Queue[str | Any], agent: Any, ctx: TurnContext, **kwargs: Any
) -> None:
    try:
        async for line in stream_turn(agent, ctx, **kwargs):
            await queue.put(line)
    finally:
        await queue.put(_STREAM_DONE)


async def _drain_stream(
    queue: asyncio.Queue[str | Any],
    *,
    runtime: AgentRuntime,
    session_id: str,
    producer: asyncio.Task[None],
) -> AsyncIterator[str]:
    try:
        while (item := await queue.get()) is not _STREAM_DONE:
            yield item
    finally:
        runtime.unregister_stream(session_id, producer)
        if not producer.done():
            producer.cancel()


def start_chat_stream(
    agent: Any,
    ctx: TurnContext,
    *,
    domain: str,
    session_id: str,
    db_session: AsyncSession,
    user_message_id: str,
    runtime: AgentRuntime,
    execution_plan: dict[str, Any] | None = None,
) -> StreamingResponse:
    """Run a turn in a cancellable task so pause works across request tasks."""
    queue: asyncio.Queue[str | Any] = asyncio.Queue()
    producer = asyncio.create_task(
        _run_stream_turn(
            queue,
            agent,
            ctx,
            domain=domain,
            session_id=session_id,
            db_session=db_session,
            user_message_id=user_message_id,
            execution_plan=execution_plan,
        )
    )
    runtime.register_stream(session_id, producer)
    return StreamingResponse(
        _drain_stream(queue, runtime=runtime, session_id=session_id, producer=producer),
        media_type="text/event-stream",
    )


def start_fast_chat_stream(
    execution: Any,
    *,
    domain: str,
    session_id: str,
    db_session: AsyncSession,
    user_message_id: str,
) -> StreamingResponse:
    """Deliver an already-completed authorised Wiki answer using the normal SSE contract."""

    async def response() -> AsyncIterator[str]:
        begin_stream()
        try:
            await record_chat_message(
                db_session,
                session_id=session_id,
                role="agent",
                text=execution.reply,
                thinking_steps=[],
                tool_calls=[],
            )
        except Exception:
            log.exception("chat_message_persist_failed", session_id=session_id)
        from src.schemas.sse_events import TokenEvent

        yield sse_line(TokenEvent(text=execution.reply))
        yield sse_line(_done(execution.reply, session_id, domain, [], user_message_id))

    return StreamingResponse(response(), media_type="text/event-stream")


async def stream_turn(
    agent: Any,
    ctx: TurnContext,
    *,
    domain: str,
    session_id: str,
    db_session: AsyncSession,
    user_message_id: str,
    execution_plan: dict[str, Any] | None = None,
) -> AsyncIterator[str]:
    begin_stream()
    state = StreamTurnState(plan=execution_plan, domain=domain, session_id=session_id)
    try:
        for line in state.start_plan():
            yield line
        async for event in stream_events_with_transcript_recovery(agent, ctx):
            for line in state.consume(event):
                yield line

        if state.terminal_tool_error is not None:
            state.fail_plan()
            reply = friendly_terminal_failure(RuntimeError(str(state.terminal_tool_error)))
            await _persist(db_session, session_id=session_id, text=reply, state=state)
            yield sse_line(_done(reply, session_id, domain, [], user_message_id))
            return

        result = await _final_state(agent, ctx)
        turn_result = await finalize_turn(result, ctx=ctx, domain=domain)
        for block in turn_result.content_blocks:
            yield sse_line(ContentBlockEvent(block=block))
        if turn_result.had_interrupt:
            state.mark_awaiting_approval(
                turn_result.interrupt_action_requests
            )
            for line in state.await_approval():
                yield line
            yield sse_line(_interrupt(turn_result.interrupt_action_requests))
        else:
            for line in state.finish_plan():
                yield line
        await _persist(db_session, session_id=session_id, text=turn_result.reply or "", state=state)
        yield sse_line(
            _done(
                turn_result.reply, session_id, domain, turn_result.content_blocks, user_message_id
            )
        )
    except GraphInterrupt as exc:
        turn_result = await finalize_turn(
            {"__interrupt__": getattr(exc, "interrupts", ())}, ctx=ctx, domain=domain
        )
        state.mark_awaiting_approval(
            turn_result.interrupt_action_requests
        )
        for line in state.await_approval():
            yield line
        await _persist(db_session, session_id=session_id, text="", state=state)
        yield sse_line(_interrupt(turn_result.interrupt_action_requests))
        yield sse_line(_done("", session_id, domain, [], user_message_id))
    except asyncio.CancelledError:
        await _persist(db_session, session_id=session_id, text=state.partial_reply, state=state)
        yield sse_line(
            PausedEvent(
                session_id=session_id,
                domain=domain,
                reply_so_far=state.partial_reply,
                user_message_id=user_message_id,
            )
        )
    except (NonRetryableToolError, GraphRecursionError) as exc:
        reply = friendly_terminal_failure(exc)
        await _persist(db_session, session_id=session_id, text=reply, state=state)
        yield sse_line(_done(reply, session_id, domain, [], user_message_id))
    except Exception:
        correlation_id = str(uuid4())
        log.exception(
            "chat_stream_failed",
            domain=domain,
            session_id=session_id,
            correlation_id=correlation_id,
        )
        yield sse_line(
            ErrorEvent(
                message="The assistant is temporarily unavailable. Please try again.",
                correlation_id=correlation_id,
            )
        )


async def _final_state(agent: Any, ctx: TurnContext) -> dict[str, Any]:
    snapshot = await agent.aget_state(ctx.invoke_config)
    state = dict(snapshot.values)
    if snapshot.interrupts:
        state["__interrupt__"] = snapshot.interrupts
    return state


def _done(
    reply: str | None, session_id: str, domain: str, blocks: list[Any], user_message_id: str
) -> DoneEvent:
    return DoneEvent(
        reply=reply or "",
        session_id=session_id,
        domain=domain,
        content_blocks=blocks,
        user_message_id=user_message_id,
    )


def _interrupt(action_requests: list[dict[str, Any]]) -> InterruptEvent:
    return InterruptEvent(
        action_requests=[
            InterruptActionRequest(
                name=request.get("name", "?"),
                args=request.get("args", {}),
                description=request.get("description"),
                allowed_decisions=request.get("allowed_decisions", []),
            )
            for request in action_requests
        ]
    )
