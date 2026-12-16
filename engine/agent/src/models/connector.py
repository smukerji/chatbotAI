"""DB-backed MCP connectors — created live through the admin UI, as an
alternative to hand-authoring config/connectors.yaml. Same dual-source
pattern as src/models/domain.py: YAML connectors load at startup, then DB
connectors load into the same ConnectorRegistry, so a domain's `connector:`
field doesn't need to know which source a given connector came from.

Credential fields (password/api_key) are stored encrypted (src/core/crypto.py)
— never plaintext — since unlike harness_users.password_hash (one-way bcrypt),
these must be recovered to actually authenticate against the connector's MCP
server. identifier is not a secret (a username/email) and stored as-is.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class Connector(Base):
    __tablename__ = "connectors"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String, unique=True, index=True)
    """Must not collide with a YAML-loaded connector's name either — enforced
    at the API layer against connector_registry.names(), same pattern as
    Domain.name's uniqueness check."""
    url: Mapped[str] = mapped_column(String)
    auth_type: Mapped[str] = mapped_column(String, default="login_password")
    """One of McpAuthType's values (src/core/config.py) — login_password,
    api_key, or none."""
    auth_url: Mapped[str] = mapped_column(String, default="")
    refresh_url: Mapped[str | None] = mapped_column(String, nullable=True)
    identifier: Mapped[str] = mapped_column(String, default="")
    password_encrypted: Mapped[str] = mapped_column(String, default="")
    api_key_encrypted: Mapped[str] = mapped_column(String, default="")
    business_id: Mapped[str] = mapped_column(String, default="")
    """Sent as the x-business-id header on every request (see McpClient.call) —
    named for its clinic-backend origin but harmless to leave blank for
    connectors that don't use tenant-scoped headers."""
    created_by_user_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
