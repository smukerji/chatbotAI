"""Domain-scoped connector catalog auth — credentials for a catalog entry
belong to one domain, not the global managed-connector registry.

Secrets use the same Fernet helpers as src/models/connector.py. A domain may
hold multiple connections to the same catalog entry (e.g. two Slack
workspaces), distinguished by `connection_name` — this row's own `id` is
already the correct per-connection key, so there is no unique constraint on
(domain, catalog_entry_id).
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class DomainCatalogConnection(Base):
    __tablename__ = "domain_catalog_connections"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    catalog_entry_id: Mapped[str] = mapped_column(String, index=True)
    """Matches connector_catalog.id (e.g. slack, stripe, custom-mcp)."""
    connection_name: Mapped[str] = mapped_column(String, default="")
    """Owner-facing label distinguishing multiple connections to the same
    catalog entry (e.g. "Slack — Sales Team"). Defaults to the catalog
    entry's display_name at creation, editable after."""
    auth_type: Mapped[str] = mapped_column(String, default="api_key")
    """api_key | login_password | none — usually mirrors the catalog hint."""
    status: Mapped[str] = mapped_column(String, default="connected")
    """connected | pending"""
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    """False = excluded from ConnectorRegistry (see register_catalog_connection
    in src/connectors/loader.py) without deleting saved credentials — a
    subagent's connector_ref pointing at a disabled connection will fail
    closed at ensure_ready() time, same as pointing at a deleted one."""
    identifier: Mapped[str] = mapped_column(String, default="")
    password_encrypted: Mapped[str] = mapped_column(String, default="")
    api_key_encrypted: Mapped[str] = mapped_column(String, default="")
    mcp_url: Mapped[str] = mapped_column(String, default="")
    """Only used for kind=mcp_custom catalog entries."""
    auth_url: Mapped[str] = mapped_column(String, default="")
    """Auth endpoint URL for login_password auth."""
    disabled_tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    """Tool names from this connection's live MCP catalog that are turned off
    for this domain — filtered out of a bound subagent's resolved tools at
    ensure_ready() time (see generic_plugin.py). Names, not indices, so a
    disable survives the connector's tool catalog changing shape; a
    since-removed tool name here is simply a no-op, not an error."""
    created_by_user_id: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
