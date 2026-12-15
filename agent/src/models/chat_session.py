"""Tracks which chat sessions (LangGraph thread_ids) belong to which user,
for the "conversation sidebar" UI. The checkpointer itself (AsyncRedisSaver)
can list checkpoints *within* a known thread_id but has no "list every
thread_id that exists" primitive — this table is the harness's own index,
not a mirror of checkpoint state.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class ChatSession(Base):
    __tablename__ = "chat_sessions"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    """Same value as the chat route's session_id / LangGraph thread_id."""
    user_id: Mapped[str] = mapped_column(String, index=True)
    domain: Mapped[str] = mapped_column(String, index=True)
    title: Mapped[str] = mapped_column(String, default="New conversation")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
