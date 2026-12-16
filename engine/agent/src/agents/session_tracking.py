from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any

from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

_TITLE_MAX_LENGTH = 60


def _display_phrase(value: str) -> str:
    return value.replace("_", " ").replace("-", " ").strip().title()


def _derive_title(message: str | None) -> str:
    if not message:
        return "New conversation"
    trimmed = message.strip().replace("\n", " ")
    normalized = trimmed.casefold()
    # This is deliberately deterministic: it produces a useful task title
    # immediately, costs no extra model call, and avoids sending a user's
    # conversation to another provider solely to name a sidebar item.
    if "pull request" in normalized or ("create" in normalized and " pr" in normalized):
        title = "Create pull request"
        if " for " in normalized:
            target = trimmed[normalized.find(" for ") + 5 :].strip(" .?!")
            if target and target.casefold() not in {"same", "this", "it", "that"}:
                title += f" for {_display_phrase(target)}"
        return title[:_TITLE_MAX_LENGTH].rstrip()
    if "create branch" in normalized:
        return "Create branch"
    if "readme" in normalized:
        return "Review README"
    if len(trimmed) <= _TITLE_MAX_LENGTH:
        return trimmed[:1].upper() + trimmed[1:]
    return trimmed[: _TITLE_MAX_LENGTH - 1].rstrip() + "…"


async def record_session_turn(
    session: AsyncSession, *, session_id: str, user_id: str, domain: str, message: str | None
) -> None:
    existing = await session.get(ChatSession, session_id)
    if existing is None:
        session.add(
            ChatSession(id=session_id, user_id=user_id, domain=domain, title=_derive_title(message))
        )
    else:
        existing.updated_at = datetime.utcnow()
    await session.commit()


async def record_chat_message(
    session: AsyncSession,
    *,
    session_id: str,
    role: str,
    text: str,
    thinking_steps: list[dict[str, Any]] | None = None,
    tool_calls: list[dict[str, Any]] | None = None,
    execution_plan: dict[str, Any] | None = None,
    message_id: str | None = None,
) -> ChatMessage:
    """message_id: pre-generated id for the row (rather than the model's own
    default) — lets a caller stamp the same id onto the LangGraph checkpoint
    message it corresponds to (see turn.py's build_turn_context), so the two
    otherwise-unrelated stores share one addressable id per turn. Needed for
    edit-and-regenerate (sessions.py's truncate route) to know which
    checkpoint messages to RemoveMessage when a display-history row is
    edited."""
    row = ChatMessage(
        session_id=session_id,
        role=role,
        text=text,
        thinking_steps=thinking_steps,
        tool_calls=tool_calls,
        execution_plan=execution_plan,
        **({"id": message_id} if message_id else {}),
    )
    session.add(row)
    await session.commit()
    return row
