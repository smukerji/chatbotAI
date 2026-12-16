"""Per-customer messaging state for business-initiated (outbound) WhatsApp messages.

One row per (connection, customer phone). It records:
- consent: whether the customer agreed to be messaged first (required by Meta policy and
  privacy law before sending templates), where that consent came from, and opt-outs;
- the 24-hour customer-service window: when the customer last wrote to the business;
- context the agent has not seen yet: business-sent messages since the last turn, so a
  reply like "YES" is understood.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class CustomerMessagingState(Base):
    __tablename__ = "customer_messaging_state"
    __table_args__ = (
        UniqueConstraint("connection_id", "phone", name="uq_customer_messaging_phone"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    connection_id: Mapped[str] = mapped_column(ForeignKey("channel_connections.id"), index=True)
    phone: Mapped[str] = mapped_column(String(32), index=True)
    """Digits only, with country code (e.g. 85291234567)."""
    display_name: Mapped[str] = mapped_column(String(255), default="")

    opted_in: Mapped[bool] = mapped_column(Boolean, default=False)
    opt_in_source: Mapped[str] = mapped_column(String(255), default="")
    """Where consent came from: 'crm_import', 'web_form', 'customer_started_chat', ..."""
    opted_in_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    opted_out_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    last_customer_message_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    pending_agent_context: Mapped[str] = mapped_column(Text, default="")

    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
