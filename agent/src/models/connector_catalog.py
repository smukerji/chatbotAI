"""Master catalog of connectors (SaaS + custom MCP) shown in the domain
wizard. The pre-seeded entries come from data/connector_catalog.json (Seed
Center); a super_admin can also add/edit/remove entries directly via
src/api/routes/connector_catalog.py's CRUD routes — the seed is a starting
point, not the only way rows get here.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class ConnectorCatalogEntry(Base):
    __tablename__ = "connector_catalog"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    """Stable slug, e.g. 'slack', 'custom-mcp'."""
    display_name: Mapped[str] = mapped_column(String)
    description: Mapped[str] = mapped_column(String, default="")
    category: Mapped[str] = mapped_column(String, default="general", index=True)
    kind: Mapped[str] = mapped_column(String, default="saas")
    """saas | mcp_custom"""
    auth_type_hint: Mapped[str] = mapped_column(String, default="api_key")
    """Display-only: api_key | login_password | none"""
    mcp_url: Mapped[str] = mapped_column(String, default="")
    """Official hosted MCP endpoint for this catalog entry. Empty for mcp_custom
    entries that require a user-supplied URL."""
    icon_path: Mapped[str] = mapped_column(String, default="")
    popular_rank: Mapped[int] = mapped_column(Integer, default=99)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    contract: Mapped[dict[str, object]] = mapped_column(JSON, default=dict)
    """Super-admin-owned provider contract: approved/required tools and
    mutation verification policy. Domain admins can select only from it."""
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
