"""Load connector definitions from a YAML file into the ConnectorRegistry.

config/connectors.yaml is the data source for "what connectors exist and how
do I reach them" — adding a new MCP-backed connector (a second clinic tenant,
Gmail, Telegram, ...) means adding an entry here, not writing a new Settings
subclass or plugin constructor argument. Same for a REST-backed connector
(type: rest_shim) — a new endpoint list here, not a new Python module.

This module is also the one place that decides which concrete client class a
connector definition becomes (McpClient vs RestShimClient) — see
_client_from_def. ConnectorRegistry itself stays client-type-agnostic.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
import yaml

from src.connectors.mcp_client import McpClient
from src.connectors.registry import ConnectorClient, ConnectorRegistry, connector_registry
from src.connectors.rest_shim import RestShimClient
from src.connectors.schema import ConnectorsFile, McpConnectorDef, resolve_env_refs
from src.core.config import McpAuthType, McpConnectorSettings
from src.core.crypto import decrypt_credential

log = structlog.get_logger(__name__)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.models.connector import Connector
    from src.models.domain_catalog_connection import DomainCatalogConnection


def _settings_from_def(definition: McpConnectorDef) -> McpConnectorSettings:
    resolved: dict[str, Any] = resolve_env_refs(
        definition.model_dump(exclude={"name", "type", "endpoints"})
    )
    return McpConnectorSettings(
        URL=resolved.get("url") or "",
        AUTH_TYPE=McpAuthType(resolved["auth_type"]),
        AUTH_URL=resolved.get("auth_url") or "",
        REFRESH_URL=resolved.get("refresh_url"),
        IDENTIFIER=resolved.get("identifier") or "",
        PASSWORD=resolved.get("password") or "",
        API_KEY=resolved.get("api_key") or "",
        BUSINESS_ID=resolved.get("business_id") or "",
        TOKEN_LIFETIME_MS=resolved["token_lifetime_ms"],
        TOKEN_REFRESH_BUFFER_MS=resolved["token_refresh_buffer_ms"],
    )


def _client_from_def(definition: McpConnectorDef) -> ConnectorClient:
    """The one dispatch point: connector type -> concrete client class. Both
    branches produce something satisfying ConnectorClient (registry.py), so
    nothing downstream of ConnectorRegistry.register_client() needs to care
    which branch ran."""
    settings = _settings_from_def(definition)
    if definition.type == "rest_shim":
        return RestShimClient(settings, definition.endpoints)
    if definition.type not in ("mcp", "builtin"):
        raise ValueError(
            f"connector {definition.name!r} has unregistrable type {definition.type!r}"
        )
    return McpClient(settings)


def parse_connectors_file(text: str) -> list[McpConnectorDef]:
    raw = yaml.safe_load(text) or {}
    return ConnectorsFile.model_validate(raw).connectors


def load_connectors(
    path: str | Path,
    *,
    registry: ConnectorRegistry | None = None,
) -> ConnectorRegistry:
    """Parse config/connectors.yaml and register each connector (mcp or
    rest_shim) into the registry (default: the shared module-level
    singleton). Idempotent to call again with an updated file — re-registering
    a name just replaces the prior client, matching
    ConnectorRegistry.register_client's existing overwrite-with-warning
    behavior."""
    target = registry if registry is not None else connector_registry
    text = Path(path).read_text()
    for definition in parse_connectors_file(text):
        target.register_client(definition.name, _client_from_def(definition))
    return target


def settings_from_connector_row(row: Connector) -> McpConnectorSettings:
    """Decrypt a DB-stored connector row's credentials and build the same
    McpConnectorSettings shape a YAML mcp-type entry would produce. DB-stored
    connectors are MCP-only today — the Connector model has no type/endpoints
    columns, so admin-created rest_shim connectors are a documented follow-on
    (config/connectors.yaml is the only rest_shim source for now)."""
    return McpConnectorSettings(
        URL=row.url,
        AUTH_TYPE=McpAuthType(row.auth_type),
        AUTH_URL=row.auth_url,
        REFRESH_URL=row.refresh_url,
        IDENTIFIER=row.identifier,
        PASSWORD=decrypt_credential(row.password_encrypted),
        API_KEY=decrypt_credential(row.api_key_encrypted),
        BUSINESS_ID=row.business_id,
    )


def register_db_connector(
    row: Connector,
    *,
    registry: ConnectorRegistry | None = None,
) -> ConnectorRegistry | None:
    """Register one DB-stored connector into the registry — called both at
    startup (for every existing row) and immediately after a new connector is
    created via the API, so it's usable in the same process without a
    restart (same live-registration guarantee as register_db_domain)."""
    from cryptography.fernet import InvalidToken

    target = registry if registry is not None else connector_registry
    try:
        settings = settings_from_connector_row(row)
        target.register(row.name, settings)
    except InvalidToken:
        log.error("invalid_credential_token", name=row.name, id=row.id)
        return None
    return target


async def load_db_connectors(
    session: AsyncSession,
    *,
    registry: ConnectorRegistry | None = None,
) -> ConnectorRegistry:
    """Load every DB-stored connector at startup, alongside load_connectors'
    YAML connectors — same ConnectorRegistry, so domain plugins never need to
    know which source a given connector name came from."""
    from sqlalchemy import select

    from src.models.connector import Connector as ConnectorModel

    target = registry if registry is not None else connector_registry
    result = await session.execute(select(ConnectorModel))
    for row in result.scalars().all():
        register_db_connector(row, registry=target)
    return target


def _normalize_url(url: str) -> str:
    """Ensure the URL has a protocol. Bare host(:port) strings like
    'localhost:8000' or 'clinic-backend:8000' are treated as http://.
    Already-qualified 'http://' / 'https://' / 'ws://' URLs pass through."""
    if not url:
        return url
    if url.startswith(("http://", "https://", "ws://", "wss://")):
        return url
    return f"http://{url}"


def settings_from_catalog_connection_row(row: DomainCatalogConnection) -> McpConnectorSettings:
    """Decrypt a DomainCatalogConnection row's credentials and build the same
    McpConnectorSettings shape settings_from_connector_row produces for the
    older managed-connector table."""
    return McpConnectorSettings(
        URL=_normalize_url(row.mcp_url),
        AUTH_TYPE=McpAuthType(row.auth_type),
        AUTH_URL=_normalize_url(row.auth_url),
        IDENTIFIER=row.identifier,
        PASSWORD=decrypt_credential(row.password_encrypted),
        API_KEY=decrypt_credential(row.api_key_encrypted),
    )


def catalog_connection_registry_name(domain: str, catalog_entry_id: str, connection_id: str) -> str:
    """The ConnectorRegistry key a DomainCatalogConnection resolves under —
    shared by register_catalog_connection (which has a full row) and
    generic_plugin.py's per-subagent connector_ref resolution (which only
    has the three id strings from SubagentConnectorRef), so both sides
    always agree on the same name without duplicating the format string."""
    return f"catalog:{domain}:{catalog_entry_id}:{connection_id}"


def register_catalog_connection(
    row: DomainCatalogConnection,
    *,
    registry: ConnectorRegistry | None = None,
    catalog_mcp_url: str = "",
) -> ConnectorRegistry | None:
    """Register one DomainCatalogConnection into the registry so a
    subagent's connector_ref can resolve it (src/domains/generic_plugin.py).
    For SaaS entries (kind=saas), the authoritative MCP URL comes from the
    ConnectorCatalogEntry.mcp_url column (seeded from connector_catalog.json
    with officially published vendor endpoints). For kind=mcp_custom entries
    the user supplies their own URL via row.mcp_url.
    Returns None (nothing registered) for a disabled or not-yet-connected row.
    """
    import os

    # Prefer row-level override (user-supplied or already normalised URL),
    # then fall back to the catalog entry's official mcp_url, then env var.
    mcp_url = row.mcp_url
    if not mcp_url and catalog_mcp_url:
        mcp_url = catalog_mcp_url
    if not mcp_url:
        env_var_name = f"{row.catalog_entry_id.upper().replace('-', '_')}_MCP_URL"
        mcp_url = os.environ.get(env_var_name, "")

    if not mcp_url:
        log.warning("catalog_connection_no_mcp_url", catalog_entry_id=row.catalog_entry_id)
        return None

    # Ensure URL always has a protocol prefix before handing to McpClient
    mcp_url = _normalize_url(mcp_url)

    if row.status != "connected" or not row.enabled:
        return None
    target = registry if registry is not None else connector_registry

    from cryptography.fernet import InvalidToken

    try:
        settings = settings_from_catalog_connection_row(row)
    except InvalidToken:
        log.error(
            "invalid_credential_token", catalog_entry_id=row.catalog_entry_id, connection_id=row.id
        )
        return None

    settings.URL = mcp_url
    if settings.AUTH_TYPE == McpAuthType.LOGIN_PASSWORD and not settings.AUTH_URL:
        # Some custom MCPs authenticate at the transport/gateway layer rather
        # than exposing this harness's login endpoint. Match the verification
        # probe: do not attempt a blank login URL during lazy registration.
        settings.AUTH_TYPE = McpAuthType.NONE
    client = McpClient(settings)
    name = catalog_connection_registry_name(row.domain, row.catalog_entry_id, row.id)
    target.register_client(name, client)
    return target


async def load_db_catalog_connections(
    session: AsyncSession,
    *,
    registry: ConnectorRegistry | None = None,
) -> ConnectorRegistry:
    """Load every connected, mcp_custom-backed DomainCatalogConnection at
    startup, alongside load_db_connectors' older-table counterpart — same
    ConnectorRegistry, so generic_plugin.py never needs to know which table a
    given connector name came from."""
    from sqlalchemy import select

    from src.models.connector_catalog import ConnectorCatalogEntry
    from src.models.domain_catalog_connection import (
        DomainCatalogConnection as DomainCatalogConnectionModel,
    )

    target = registry if registry is not None else connector_registry
    result = await session.execute(select(DomainCatalogConnectionModel))
    rows = result.scalars().all()

    catalog_entries = await session.execute(select(ConnectorCatalogEntry))
    catalog_map = {c.id: c.mcp_url for c in catalog_entries.scalars().all()}

    for row in rows:
        register_catalog_connection(
            row,
            registry=target,
            catalog_mcp_url=catalog_map.get(row.catalog_entry_id, ""),
        )
    return target


async def lazy_register_catalog_connection(session: AsyncSession, name: str) -> None:
    """Query and register a DomainCatalogConnection on-demand if missing from the registry."""
    if not name.startswith("catalog:"):
        return
    parts = name.split(":")
    if len(parts) != 4:
        return
    connection_id = parts[3]

    from sqlalchemy import select

    from src.models.connector_catalog import ConnectorCatalogEntry
    from src.models.domain_catalog_connection import (
        DomainCatalogConnection as DomainCatalogConnectionModel,
    )

    result = await session.execute(
        select(DomainCatalogConnectionModel).where(DomainCatalogConnectionModel.id == connection_id)
    )
    row = result.scalar_one_or_none()
    if row is not None:
        cat_result = await session.execute(
            select(ConnectorCatalogEntry).where(ConnectorCatalogEntry.id == row.catalog_entry_id)
        )
        cat = cat_result.scalar_one_or_none()
        register_catalog_connection(row, catalog_mcp_url=cat.mcp_url if cat else "")
