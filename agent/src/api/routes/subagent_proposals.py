"""Propose a subagent grouping from a connector's live tools, before a
DomainCatalogConnection row (or even a domain) necessarily exists.

Domain-less by design (matches connectors.py / plugin_admin.py): the
new-domain wizard needs this before any domain exists at all, and domain
creation itself is already a super_admin-only action (domain_admin.py's
create_domain), so gating on require_super_admin doesn't narrow who can
reach this compared to who can reach the wizard in the first place.
"""

from __future__ import annotations

import os

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep, require_super_admin
from src.connectors.loader import (
    _normalize_url,
    lazy_register_catalog_connection,
    settings_from_catalog_connection_row,
)
from src.connectors.mcp_client import McpClient
from src.connectors.registry import UnknownConnectorError, connector_registry
from src.core.config import McpAuthType
from src.core.crypto import encrypt_credential
from src.domains.registry import domain_registry
from src.domains.subagent_grouping import propose_subagent_groups
from src.models.connector_catalog import ConnectorCatalogEntry
from src.models.domain import Domain
from src.models.domain_catalog_connection import DomainCatalogConnection
from src.schemas.subagent_grouping import (
    ProposeSubagentGroupingRequest,
    ProposeSubagentGroupingResponse,
    SuggestedSubagentGroupOut,
)

router = APIRouter(
    prefix="/catalog", tags=["subagent-proposals"], dependencies=[Depends(require_super_admin)]
)


async def _existing_names_for_domain(session: SessionDep, domain: str | None) -> list[str]:
    """Names already in use, for dedup — mirrors _auto_create_subagent's
    lookup in domain_catalog_connections.py. Empty for a brand-new domain
    that doesn't exist yet (Case 2 with no domain context)."""
    if not domain:
        return []
    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is not None:
        return [s.get("name", "") for s in (domain_row.subagents or [])]
    try:
        plugin = domain_registry.resolve(domain)
    except Exception:
        return []
    definition = getattr(plugin, "_definition", None)
    return [s.name for s in definition.subagents] if definition is not None else []


async def _live_tools_via_connector_name(
    session: SessionDep, connector_name: str
) -> tuple[str, str | None, list[str]]:
    """Case 1: any already-registered connector — a plain managed Connector
    or a DomainCatalogConnection, since GET /connectors/{name}/tools already
    treats both identically (same ConnectorRegistry, keyed by name). Returns
    (display_name, catalog_entry_id_or_None, tool_names).

    display_name is best-effort: if this name happens to be a catalog
    connection's registry name, look up its real catalog display_name;
    otherwise fall back to the raw connector name itself (a plain managed
    Connector has no richer label to show)."""
    await lazy_register_catalog_connection(session, connector_name)
    try:
        client = connector_registry.resolve(connector_name)
    except UnknownConnectorError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown or unregistered connector {connector_name!r}: {exc}",
        ) from exc

    catalog_tools = await client.list_tools()
    tool_names = [t["name"] for t in catalog_tools if t.get("name")]

    display_name = connector_name
    catalog_entry_id: str | None = None
    # catalog_connection_registry_name's format is "catalog:{domain}:{catalog_entry_id}:{connection_id}"
    # — best-effort parse to find a friendlier display name; any mismatch
    # just falls back to the raw connector_name above, never an error.
    parts = connector_name.split(":")
    if len(parts) == 4 and parts[0] == "catalog":
        connection_id = parts[3]
        row = await session.get(DomainCatalogConnection, connection_id)
        if row is not None:
            cat = await session.get(ConnectorCatalogEntry, row.catalog_entry_id)
            if cat is not None:
                display_name = cat.display_name
                catalog_entry_id = cat.id

    return display_name, catalog_entry_id, tool_names


async def _live_tools_via_draft(
    session: SessionDep, request: ProposeSubagentGroupingRequest
) -> tuple[str, ConnectorCatalogEntry, list[str]]:
    """Case 2: no persisted row — build an in-memory, never-saved
    DomainCatalogConnection-shaped object with only the fields
    settings_from_catalog_connection_row actually reads, and hit the live
    server directly. Same URL-resolution and client-construction pattern
    test_domain_catalog_connection already uses, just without a DB row.
    Returns (display_name, catalog_entry, tool_names) — the full entry, not
    just its id, so the caller doesn't need a second lookup for
    category/description."""
    assert request.catalog_entry_id is not None
    cat = await session.get(ConnectorCatalogEntry, request.catalog_entry_id)
    if cat is None or not cat.enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown or disabled catalog entry {request.catalog_entry_id!r}",
        )

    mcp_url = request.mcp_url.strip() or cat.mcp_url
    if not mcp_url:
        env_var = f"{cat.id.upper().replace('-', '_')}_MCP_URL"
        mcp_url = os.environ.get(env_var, "")
    mcp_url = _normalize_url(mcp_url)
    if not mcp_url:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="No MCP URL configured for this connector. Provide mcp_url or set it on the catalog entry.",
        )

    draft_row = DomainCatalogConnection(
        catalog_entry_id=cat.id,
        auth_type=request.auth_type,
        mcp_url=mcp_url,
        auth_url=request.auth_url,
        identifier=request.identifier,
        password_encrypted=encrypt_credential(request.password) if request.password else "",
        api_key_encrypted=encrypt_credential(request.api_key) if request.api_key else "",
    )
    settings = settings_from_catalog_connection_row(draft_row)
    settings.URL = mcp_url
    if settings.AUTH_TYPE == McpAuthType.LOGIN_PASSWORD and not settings.AUTH_URL:
        settings.AUTH_TYPE = McpAuthType.NONE

    try:
        client = McpClient(settings)
        catalog_tools = await client.list_tools(refresh=True)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"could not reach MCP server: {exc}",
        ) from exc

    tool_names = [t["name"] for t in catalog_tools if t.get("name")]
    return cat.display_name, cat, tool_names


@router.post(
    "/propose-subagents",
    summary="Propose a subagent grouping from a connector's live tools — writes nothing",
)
async def propose_subagents(
    request: ProposeSubagentGroupingRequest,
    _user: CurrentUser,
    session: SessionDep,
) -> ProposeSubagentGroupingResponse:
    if request.connector_name:
        display_name, catalog_entry_id, tool_names = await _live_tools_via_connector_name(
            session, request.connector_name
        )
        resolved_via = "connector"
        connector_name = request.connector_name
        category = ""
        connector_description = ""
        if catalog_entry_id is not None:
            cat = await session.get(ConnectorCatalogEntry, catalog_entry_id)
            if cat is not None:
                category = cat.category
                connector_description = cat.description
    else:
        display_name, cat, tool_names = await _live_tools_via_draft(session, request)
        resolved_via = "draft"
        catalog_entry_id = cat.id
        connector_name = cat.id
        category = cat.category
        connector_description = cat.description

    existing_names = await _existing_names_for_domain(session, request.domain)
    groups, uncovered = await propose_subagent_groups(
        display_name=display_name,
        category=category,
        connector_description=connector_description,
        tool_names=tool_names,
        existing_names=existing_names,
    )

    return ProposeSubagentGroupingResponse(
        resolved_via=resolved_via,
        connector_name=connector_name,
        catalog_entry_id=catalog_entry_id,
        display_name=display_name,
        groups=[
            SuggestedSubagentGroupOut(
                name=g.name,
                description=g.description,
                system_prompt=g.system_prompt,
                tools=g.tools,
                destructive_tools=g.destructive_tools,
            )
            for g in groups
        ],
        uncovered_tools=uncovered,
    )
