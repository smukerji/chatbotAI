"""DB-backed wrapper plugins — the adapter between one backend and the
standard tool contract, created through the admin UI.

Same dual-source pattern as connectors and domains: a plugin can come from the
database or (later) from config, and a domain's `plugin` field never needs to
know which. Unlike connectors, nothing here is secret — a wrapper is a name
mapping, and the credentials belong to the connector it points at.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class PluginDefinition(Base):
    __tablename__ = "plugin_definitions"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String, unique=True, index=True)
    """Referenced by Domain.plugin. Must not collide with an already-registered
    plugin — enforced at the API layer against plugin_registry.names()."""
    connector: Mapped[str] = mapped_column(String, index=True)
    """Connector-registry name this wrapper adapts. Indexed because deleting a
    connector has to find the wrappers depending on it."""
    tool_map: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """standard tool name -> {"backend_tool": ..., "description_override": ...}"""
    custom_tools: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    """Capabilities no standard tool covers, exposed under their backend name."""
    gated_tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    """Extra human-in-the-loop gating on top of the catalog's own defaults.
    Additive only — a wrapper can gate more, never less."""
    created_by_user_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
