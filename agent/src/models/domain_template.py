"""Business-owner-facing templates — a curated, pre-tested Domain configuration
that a non-technical Business Owner can activate without ever seeing a
connector, plugin, or tool name.

Authored by Platform team via the "Save as Template" action on an existing,
already-working Domain (see domain_admin.py's save_as_template route): the
template freezes that Domain's technical assembly (connector, plugin, tools,
agent_mode, base guardrails) and declares which parts of it a Business Owner
is allowed to fill in (business name/hours/policies/tone) or toggle
(plain-language safety switches). Everything not declared fillable/toggleable
stays exactly as Platform team configured it.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class DomainTemplate(Base):
    __tablename__ = "domain_templates"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String, unique=True, index=True)
    """Internal slug, e.g. 'clinic-booking'. Never shown to a Business Owner."""
    display_name: Mapped[str] = mapped_column(String)
    """Business-facing template card title, e.g. 'Book appointments'."""
    display_description: Mapped[str] = mapped_column(String, default="")
    """One-line business-facing description shown on the template card."""
    category: Mapped[str] = mapped_column(String, index=True, default="general")
    """Business-facing grouping, e.g. 'booking' | 'faq' | 'orders'."""
    source_domain_id: Mapped[str | None] = mapped_column(String, nullable=True)
    """The reference Domain.id this was "Save as Template"-d from. Nullable
    since a template can later be edited independently of its origin domain."""

    agent_mode: Mapped[str] = mapped_column(String, default="react")
    prompt_profile: Mapped[str] = mapped_column(String, default="generic")
    system_prompt_template: Mapped[str] = mapped_column(String, default="")
    """system_prompt with {{variable}} placeholders filled from fillable_schema
    answers before a Domain is created from this template."""
    connector: Mapped[str | None] = mapped_column(String, nullable=True)
    plugin: Mapped[str | None] = mapped_column(String, nullable=True)
    inline_tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    subagents: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    base_guardrails: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """Guardrail defaults before any safety-toggle overrides from the Business
    Owner are applied on top."""

    fillable_schema: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    """Ordered list of {key, label, help_text, kind, required} describing the
    "tell us about your business" form. `key` matches a
    {{variable}} placeholder in system_prompt_template."""
    safety_toggle_schema: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    """Ordered list of {key, label, default, guardrail_patch} describing the
    plain-language safety toggles. guardrail_patch is merged onto
    base_guardrails when a toggle is enabled."""

    activation_count: Mapped[int] = mapped_column(Integer, default=0)
    """Denormalized count of Business-Owner publishes derived from this
    template — incremented on each successful activation, never decremented."""

    created_by_user_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
