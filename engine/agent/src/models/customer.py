"""Customer memory: one record per real person per business.

A business (Domain) sees the same person through many doors: a WhatsApp number, a web
chat thread, a lead form, a booking. Each door is a ``CustomerIdentity`` (a phone, an
email, or a channel-specific id). Identities that point at the same person hang off one
``Customer``, so the agent and the owner see one history instead of strangers.

Merging is never silent: whenever two existing customers turn out to be the same person
(e.g. a lead's phone later writes on WhatsApp), a ``CustomerMergeLog`` row records what
moved, so the merge can be undone if it was wrong (shared family phone, typo, ...).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base

# Identity kinds.
PHONE = "phone"
EMAIL = "email"
CHANNEL = "channel"
IDENTITY_KINDS = (PHONE, EMAIL, CHANNEL)


class Customer(Base):
    __tablename__ = "customers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain_id: Mapped[str] = mapped_column(ForeignKey("domains.id", ondelete="CASCADE"), index=True)
    display_name: Mapped[str] = mapped_column(String(255), default="")
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)
    summary: Mapped[str] = mapped_column(Text, default="")
    """Short running summary the agent reads at the start of a turn (filled in a later step)."""
    merged_into_id: Mapped[str | None] = mapped_column(
        ForeignKey("customers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    """Set when this record was merged into another one; such records are kept only so a
    merge can be undone, and are never returned as a live customer."""
    first_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class CustomerIdentity(Base):
    __tablename__ = "customer_identities"
    __table_args__ = (
        UniqueConstraint("domain_id", "kind", "value", name="uq_customer_identity"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain_id: Mapped[str] = mapped_column(ForeignKey("domains.id", ondelete="CASCADE"), index=True)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(16))
    """'phone' (digits with country code), 'email' (lower-case) or 'channel'
    ('<provider>:<id>', e.g. 'web:<thread id>', 'telegram:<chat id>')."""
    value: Mapped[str] = mapped_column(String(320))
    source: Mapped[str] = mapped_column(String(64), default="")
    """Where we learned it: 'whatsapp', 'web_chat', 'lead_form', 'booking', 'crm_import', ..."""
    verified: Mapped[bool] = mapped_column(Boolean, default=False)
    """True when the channel proves it (a WhatsApp number writing to us); False when the
    customer just typed it."""
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class CustomerMergeLog(Base):
    __tablename__ = "customer_merge_log"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain_id: Mapped[str] = mapped_column(ForeignKey("domains.id", ondelete="CASCADE"), index=True)
    kept_id: Mapped[str] = mapped_column(ForeignKey("customers.id", ondelete="CASCADE"), index=True)
    merged_id: Mapped[str] = mapped_column(ForeignKey("customers.id", ondelete="CASCADE"), index=True)
    moved_identity_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    merged_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """The merged record's name/tags/summary before the merge, restored on undo."""
    reason: Mapped[str] = mapped_column(String(255), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    undone_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class CustomerSession(Base):
    """Which customer a conversation (engine chat session) belongs to.

    ``trusted`` is True only when the channel itself proves who is writing (a WhatsApp
    number, a Telegram/Slack account). Only trusted conversations may see the customer's
    earlier history: on the website anyone can type someone else's email.
    """

    __tablename__ = "customer_sessions"
    __table_args__ = (UniqueConstraint("session_id", name="uq_customer_session"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain_id: Mapped[str] = mapped_column(ForeignKey("domains.id", ondelete="CASCADE"), index=True)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    session_id: Mapped[str] = mapped_column(String(64))
    channel: Mapped[str] = mapped_column(String(32), default="")
    trusted: Mapped[bool] = mapped_column(Boolean, default=False)
    first_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    summary: Mapped[str] = mapped_column(Text, default="")
    """Short summary of this conversation (what the customer wanted, what happened, the
    outcome), written once the conversation has gone quiet. See conversation_summary."""
    summary_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    summarized_upto: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    """Time of the newest message the summary covers; a newer message makes it due again."""
    visitor: Mapped[str] = mapped_column(String(64), default="", index=True)
    """Website widget only: the random id the widget keeps in the visitor's browser. A
    later chat from the same browser gets a short continuity brief from these sessions'
    summaries (never facts or contact details; the browser proves nothing)."""


# Note kinds.
FACT = "fact"
LEAD = "lead"
BOOKING = "booking"
OPEN_ITEM = "open_item"
"""Something left unresolved in a conversation (an unanswered question, a pending quote,
a promised callback). Closed by setting ``resolved_at`` when a later conversation settles it."""


class CustomerNote(Base):
    """Something worth remembering about a customer: a fact the agent or owner saved,
    or a lead/booking the agent made."""

    __tablename__ = "customer_notes"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    domain_id: Mapped[str] = mapped_column(ForeignKey("domains.id", ondelete="CASCADE"), index=True)
    customer_id: Mapped[str] = mapped_column(
        ForeignKey("customers.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(16))
    text: Mapped[str] = mapped_column(String(500))
    source: Mapped[str] = mapped_column(String(16), default="agent")
    """'agent', 'owner' or 'system'."""
    verified: Mapped[bool] = mapped_column(Boolean, default=False)
    """False when it came from a conversation that didn't prove who was writing."""
    session_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, index=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    """Open items only: when it was settled (None = still open)."""
