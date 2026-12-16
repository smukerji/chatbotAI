from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel


class ChatSessionResponse(BaseModel):
    id: str
    domain: str
    title: str
    created_at: datetime
    updated_at: datetime


class CreateSessionRequest(BaseModel):
    """Create an empty conversation before its first turn starts."""

    domain: str


class RenameSessionRequest(BaseModel):
    title: str


class EditMessageRequest(BaseModel):
    text: str
    confirm_discard_mutations: bool = False
    """Must be explicitly set once the caller has already been warned (via a
    prior 409 from this same route) that truncating this thread would
    discard a turn containing a completed write (create/update/delete) —
    the write itself already executed and is NOT undone by editing, only
    hidden from the visible thread. See sessions.py's truncate_and_edit_message."""


class EditMessageResponse(BaseModel):
    id: str
    role: str
    text: str
    timestamp: datetime
    discarded_message_count: int
    """How many later messages (both display rows and checkpoint messages)
    were removed as a result of this edit — surfaced so the client can
    show "N later messages were removed" rather than silently vanishing
    them."""
