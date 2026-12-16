"""Durable channel records for provider-backed domain conversations."""

from __future__ import annotations

import secrets
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


def new_webhook_key() -> str:
    """Return an opaque routing key; the provider secret remains encrypted."""
    return secrets.token_urlsafe(24)


class ChannelConnection(Base):
    __tablename__ = "channel_connections"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String(255), index=True)
    provider: Mapped[str] = mapped_column(String(64), index=True)
    display_name: Mapped[str] = mapped_column(String(120), default="")
    status: Mapped[str] = mapped_column(String(32), default="pending")
    # Desired participation in the next published revision. `enabled` remains
    # the operational/live value and is only changed after activation succeeds.
    draft_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    credential_encrypted: Mapped[str] = mapped_column(Text, default="")
    provider_identity: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    provider_account_id: Mapped[str | None] = mapped_column(
        String(64), nullable=True, unique=True, index=True
    )
    """The provider's id for the number/bot this connection owns (Meta phone_number_id).
    Unique across ALL businesses so an inbound message can only ever route to one."""
    webhook_key: Mapped[str] = mapped_column(
        String(128), unique=True, index=True, default=new_webhook_key
    )
    webhook_secret_encrypted: Mapped[str] = mapped_column(Text, default="")
    draft_config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    live_config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    live_revision: Mapped[int] = mapped_column(Integer, default=0)
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_inbound_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_error: Mapped[str] = mapped_column(Text, default="")
    created_by: Mapped[str] = mapped_column(String(36), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class ChannelInvite(Base):
    __tablename__ = "channel_invites"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    token_hash: Mapped[str] = mapped_column(String(512))
    label: Mapped[str] = mapped_column(String(120), default="")
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_by: Mapped[str] = mapped_column(String(36), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class ChannelParticipant(Base):
    __tablename__ = "channel_participants"
    __table_args__ = (
        UniqueConstraint("connection_id", "provider_user_id", name="uq_channel_participant_user"),
        UniqueConstraint("connection_id", "provider_chat_id", name="uq_channel_participant_chat"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    provider_user_id: Mapped[str] = mapped_column(String(128))
    provider_chat_id: Mapped[str] = mapped_column(String(128))
    display_name: Mapped[str] = mapped_column(String(255), default="")
    invite_id: Mapped[str | None] = mapped_column(ForeignKey("channel_invites.id"), nullable=True)
    blocked: Mapped[bool] = mapped_column(Boolean, default=False)
    enrolled_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class ChannelConversation(Base):
    __tablename__ = "channel_conversations"
    __table_args__ = (
        UniqueConstraint("connection_id", "participant_id", name="uq_channel_conversation"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    participant_id: Mapped[str] = mapped_column(ForeignKey("channel_participants.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("chat_sessions.id"), unique=True, index=True)
    active_revision: Mapped[int] = mapped_column(Integer, default=0)
    # --- human takeover -------------------------------------------------------------
    handled_by: Mapped[str] = mapped_column(String(16), default="agent", index=True)
    """'agent' or 'human'. While 'human', the agent stays silent on this chat."""
    taken_over_by: Mapped[str] = mapped_column(String(255), default="")
    taken_over_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_staff_activity_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_customer_message_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_agent_reply_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    handoff_context: Mapped[str] = mapped_column(Text, default="")
    """What staff and customer said while a person handled the chat; shown to the
    agent once on its next turn so it picks up where staff left off."""
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class ChannelInboundEvent(Base):
    __tablename__ = "channel_inbound_events"
    __table_args__ = (
        UniqueConstraint("connection_id", "provider_event_id", name="uq_channel_event"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    provider_event_id: Mapped[str] = mapped_column(String(128))
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, index=True)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    processed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class ChannelDelivery(Base):
    __tablename__ = "channel_deliveries"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    participant_id: Mapped[str] = mapped_column(ForeignKey("channel_participants.id"), index=True)
    inbound_event_id: Mapped[str | None] = mapped_column(
        ForeignKey("channel_inbound_events.id"), nullable=True, index=True
    )
    kind: Mapped[str] = mapped_column(String(32), default="message")
    message_text: Mapped[str] = mapped_column(Text, default="")
    provider_message_id: Mapped[str] = mapped_column(String(128), default="")
    status: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class ChannelApproval(Base):
    __tablename__ = "channel_approvals"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    participant_id: Mapped[str] = mapped_column(ForeignKey("channel_participants.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("chat_sessions.id"), index=True)
    action_requests: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    live_revision: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    provider_message_id: Mapped[str] = mapped_column(String(128), default="")
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
