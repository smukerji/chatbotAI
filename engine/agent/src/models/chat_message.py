from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models.base import Base


class ChatMessage(Base):
    __tablename__ = "chat_messages"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    session_id: Mapped[str] = mapped_column(
        String, ForeignKey("chat_sessions.id", ondelete="CASCADE"), index=True
    )
    role: Mapped[str] = mapped_column(String)  # 'user' or 'agent'
    text: Mapped[str] = mapped_column(String, default="")
    thinking_steps: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    tool_calls: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    execution_plan: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    # Relationship back to ChatSession
    session = relationship("ChatSession", back_populates="messages")


# Update ChatSession to hold the relationship
from src.models.chat_session import ChatSession  # noqa: E402

ChatSession.messages = relationship(
    "ChatMessage",
    order_by="ChatMessage.created_at",
    back_populates="session",
    cascade="all, delete-orphan",
)
