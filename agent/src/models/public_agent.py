"""Public agent records, invitations, and invite-scoped guest sessions."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


def new_public_id() -> str:
    """Return a prefixed ULID: opaque, immutable, and time-sortable.

    Avoiding a package dependency keeps this identity generator available in
    the lightweight worker images too. A ULID is 48 timestamp bits followed
    by 80 cryptographically random bits encoded with Crockford base32.
    """
    alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    value = (int(datetime.now(UTC).timestamp() * 1000) << 80) | secrets.randbits(80)
    encoded = ""
    for _ in range(26):
        value, index = divmod(value, 32)
        encoded = alphabet[index] + encoded
    return f"agt_{encoded}"


class PublicAgent(Base):
    __tablename__ = "public_agents"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    public_id: Mapped[str] = mapped_column(
        String(64), unique=True, index=True, default=new_public_id
    )
    domain: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    slug: Mapped[str] = mapped_column(String(255), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    password_hash: Mapped[str] = mapped_column(String(512), default="")
    capability_policy: Mapped[dict[str, Any]] = mapped_column(
        JSON,
        default=lambda: {"mode": "approved_read", "allowed_tools": [], "mutation_tools": []},
    )
    presentation_profile: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """Editable Studio draft. It never reaches the public metadata route."""
    live_presentation_profile: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """The profile copied during Deploy agent and visible to public visitors."""
    execution_mode: Mapped[str] = mapped_column(String(64), default="shared_harness")
    live_revision: Mapped[int] = mapped_column(Integer, default=1)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow
    )


class PublicAgentInvite(Base):
    __tablename__ = "public_agent_invites"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    public_agent_id: Mapped[str] = mapped_column(ForeignKey("public_agents.id"), index=True)
    code_hash: Mapped[str] = mapped_column(String(512))
    label: Mapped[str] = mapped_column(String(255), default="")
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    max_uses: Mapped[int | None] = mapped_column(Integer, nullable=True)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow)


class PublicGuestSession(Base):
    __tablename__ = "public_guest_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    public_agent_id: Mapped[str] = mapped_column(ForeignKey("public_agents.id"), index=True)
    invite_id: Mapped[str] = mapped_column(ForeignKey("public_agent_invites.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=datetime.utcnow)
