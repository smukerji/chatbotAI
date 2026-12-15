"""Lists/renames the current user's tracked chat sessions — see
models/chat_session.py's docstring for why this table exists (the
checkpointer has no "list every thread" primitive of its own). Session
rows themselves are written by chat.py, not here — this router is
read/rename/delete/edit only (edit-and-regenerate also reaches into the
LangGraph checkpointer directly — see truncate_and_edit_message below).
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, status
from langchain_core.messages import HumanMessage, RemoveMessage
from sqlalchemy import select

from src.api.deps import (  # noqa: TC001 - FastAPI needs these real at runtime
    CurrentUser,
    SessionDep,
)
from src.domains.registry import UnknownDomainError, domain_registry
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
from src.schemas.chat_session import (
    ChatSessionResponse,
    CreateSessionRequest,
    EditMessageRequest,
    EditMessageResponse,
    RenameSessionRequest,
)

router = APIRouter(prefix="/sessions", tags=["sessions"])


def _response(session: ChatSession) -> ChatSessionResponse:
    return ChatSessionResponse(
        id=session.id,
        domain=session.domain,
        title=session.title,
        created_at=session.created_at,
        updated_at=session.updated_at,
    )


@router.get("", summary="List the current user's chat sessions, most recently active first")
async def list_sessions(user: CurrentUser, session: SessionDep) -> list[ChatSessionResponse]:
    result = await session.execute(
        select(ChatSession)
        .where(ChatSession.user_id == user.id)
        .order_by(ChatSession.updated_at.desc())
    )
    return [_response(s) for s in result.scalars().all()]


@router.post("", status_code=status.HTTP_201_CREATED, summary="Start an empty chat session")
async def create_session(
    request: CreateSessionRequest, user: CurrentUser, session: SessionDep
) -> ChatSessionResponse:
    """Persist a thread as soon as the user starts it, rather than waiting
    for the first streamed turn to create it implicitly."""
    try:
        domain_registry.resolve(request.domain)
    except UnknownDomainError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    if not user.can_administer(request.domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"not authorized for domain {request.domain!r}",
        )

    chat_session = ChatSession(
        id=str(uuid4()),
        user_id=user.id,
        domain=request.domain,
        title="New conversation",
        created_at=datetime.utcnow(),
        updated_at=datetime.utcnow(),
    )
    session.add(chat_session)
    await session.commit()
    await session.refresh(chat_session)
    return _response(chat_session)


@router.put("/{session_id}", summary="Rename a chat session")
async def rename_session(
    session_id: str, request: RenameSessionRequest, user: CurrentUser, session: SessionDep
) -> ChatSessionResponse:
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")
    chat_session.title = request.title
    await session.commit()
    await session.refresh(chat_session)
    return _response(chat_session)


@router.delete(
    "/{session_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a session from the list",
)
async def delete_session(session_id: str, user: CurrentUser, session: SessionDep) -> None:
    """Removes the harness's tracking row only — does not delete the
    underlying checkpointer thread (out of scope here; the conversation
    history in Redis is left alone, just no longer listed in the sidebar)."""
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")
    await session.delete(chat_session)
    await session.commit()


@router.get("/{session_id}/messages", summary="Get message history for a session")
async def get_session_messages(
    session_id: str, user: CurrentUser, session: SessionDep
) -> list[dict[str, Any]]:
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")

    result = await session.execute(
        select(ChatMessage)
        .where(ChatMessage.session_id == session_id)
        .order_by(ChatMessage.created_at.asc())
    )
    messages = result.scalars().all()
    return [
        {
            "id": m.id,
            "role": m.role,
            "text": m.text,
            "timestamp": m.created_at.isoformat(),
            "thinkingSteps": m.thinking_steps,
            "toolCalls": m.tool_calls,
            "executionPlan": m.execution_plan,
        }
        for m in messages
    ]


def _turn_contains_gated_mutation(
    tool_calls: list[dict[str, Any]] | None, gated_names: set[str]
) -> bool:
    if not tool_calls or not gated_names:
        return False
    return any(tc.get("toolName") in gated_names for tc in tool_calls)


def _domain_gated_tool_names(domain: str) -> set[str]:
    """Every tool name any subagent in this domain declares interrupt_on —
    i.e. tools the domain itself considers high-stakes enough to require
    human approval before executing (create/update/delete-style writes).
    Empty for react/vanilla-mode domains (no subagents to read interrupt_on
    from) — edit-and-regenerate simply skips the mutation warning for those,
    since there's no equivalent signal available yet."""
    try:
        plugin = domain_registry.resolve(domain)
    except UnknownDomainError:
        return set()
    subagent_definitions = getattr(plugin, "subagent_definitions", None)
    if subagent_definitions is None:
        return set()
    names: set[str] = set()
    for subagent in subagent_definitions():
        names.update(subagent.interrupt_on)
    return names


@router.put(
    "/{session_id}/messages/{message_id}",
    summary="Edit a user message, discard everything after it, and let the caller regenerate",
)
async def truncate_and_edit_message(
    session_id: str,
    message_id: str,
    request: EditMessageRequest,
    http_request: Request,
    user: CurrentUser,
    session: SessionDep,
) -> EditMessageResponse:
    """Editing an earlier message must also drop every later turn from both
    stores, or the agent's next reply would be generated against a thread
    that still contains the pre-edit text (display DB) and the checkpointer
    would still have the original message too (LangGraph replays full
    thread history every turn — see turn.py's messages_before_count
    docstring). This route truncates both; the caller is expected to follow
    up with a normal POST /chat on the same session_id to regenerate.

    Only user messages can be edited this way — an agent reply has no
    "resend with different input" meaning.
    """
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")

    chat_message = await session.get(ChatMessage, message_id)
    if chat_message is None or chat_message.session_id != session_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="message not found")
    if chat_message.role != "user":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="only user messages can be edited"
        )

    # Display-history rows created at or after this one, in order — these
    # (minus the edited row itself, handled separately below) get deleted.
    later_rows_result = await session.execute(
        select(ChatMessage)
        .where(
            ChatMessage.session_id == session_id, ChatMessage.created_at >= chat_message.created_at
        )
        .order_by(ChatMessage.created_at.asc())
    )
    rows_at_or_after = later_rows_result.scalars().all()
    rows_after = [r for r in rows_at_or_after if r.id != chat_message.id]

    if not request.confirm_discard_mutations:
        gated_names = _domain_gated_tool_names(chat_session.domain)
        has_gated_mutation = any(
            _turn_contains_gated_mutation(r.tool_calls, gated_names) for r in rows_after
        )
        if has_gated_mutation:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Editing this message will hide a later turn that included a "
                    "completed booking change — it will NOT undo that change. "
                    "Resend with confirm_discard_mutations=true to proceed anyway."
                ),
            )

    runtime = http_request.app.state.agent_runtime
    try:
        agent = await runtime.get_agent(chat_session.domain)
    except UnknownDomainError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    invoke_config = {"configurable": {"thread_id": session_id}}
    state = await agent.aget_state(invoke_config)
    checkpoint_messages = list((state.values or {}).get("messages", []))
    edited_index = next(
        (i for i, m in enumerate(checkpoint_messages) if getattr(m, "id", None) == message_id),
        None,
    )
    checkpoint_discard_count = 0
    if edited_index is not None:
        to_remove = checkpoint_messages[edited_index:]
        checkpoint_discard_count = len(to_remove)
        await agent.aupdate_state(
            invoke_config, {"messages": [RemoveMessage(id=m.id) for m in to_remove]}
        )
    # edited_index is None if this message predates the id-bridging fix
    # (chat.py started stamping ChatMessage.id onto the checkpointed
    # HumanMessage) — degrade gracefully: the display history still gets
    # truncated below, just without touching checkpoint state, so a
    # regenerate afterward will still work but the old text technically
    # remains in the agent's raw context for that one turn.

    for row in rows_after:
        await session.delete(row)

    # Re-stamp the checkpoint's HumanMessage with the edited text under the
    # SAME id, so POST /chat's next turn on this session_id continues from
    # exactly where this one now ends — mirrors the id-bridging turn.py
    # already does for a brand new turn, just replayed here for the edit.
    if edited_index is not None:
        await agent.aupdate_state(
            invoke_config, {"messages": [HumanMessage(content=request.text, id=message_id)]}
        )

    chat_message.text = request.text
    await session.commit()
    await session.refresh(chat_message)

    return EditMessageResponse(
        id=chat_message.id,
        role=chat_message.role,
        text=chat_message.text,
        timestamp=chat_message.created_at,
        discarded_message_count=max(len(rows_after), checkpoint_discard_count - 1),
    )


@router.get(
    "/{session_id}/trace", summary="Get structured execution trace and timeline for a session"
)
async def get_session_trace(
    session_id: str, user: CurrentUser, session: SessionDep
) -> dict[str, Any]:
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")

    result = await session.execute(
        select(ChatMessage)
        .where(ChatMessage.session_id == session_id)
        .order_by(ChatMessage.created_at.asc())
    )
    messages = result.scalars().all()

    turns: list[dict[str, Any]] = []
    current_turn: dict[str, Any] | None = None
    turn_index = 0

    for msg in messages:
        if msg.role == "user":
            if current_turn is not None:
                turns.append(current_turn)
            turn_index += 1
            current_turn = {
                "turnIndex": turn_index,
                "userMessage": msg.text,
                "userTimestamp": msg.created_at.isoformat(),
                "agentReply": "",
                "agentTimestamp": None,
                "thinkingSteps": [],
                "toolCalls": [],
            }
        elif msg.role == "agent" and current_turn is not None:
            current_turn["agentReply"] = msg.text
            current_turn["agentTimestamp"] = msg.created_at.isoformat()
            current_turn["thinkingSteps"] = msg.thinking_steps or []
            current_turn["toolCalls"] = msg.tool_calls or []

    if current_turn is not None:
        turns.append(current_turn)

    return {
        "sessionId": chat_session.id,
        "domain": chat_session.domain,
        "title": chat_session.title,
        "createdAt": chat_session.created_at.isoformat(),
        "updatedAt": chat_session.updated_at.isoformat(),
        "turnCount": len(turns),
        "turns": turns,
    }
