"""Domain-scoped catalog connector auth — list / upsert / delete.

Credentials never leave the domain that saved them. Catalog rows are the
browseable master list; this table is the per-domain connect state.
"""

from __future__ import annotations

import json
from datetime import datetime

import structlog
from fastapi import APIRouter, HTTPException, Request, status
from sqlalchemy import or_, select

from src.api.deps import (  # noqa: TC001 — FastAPI resolves Depends() at runtime
    CurrentUser,
    SessionDep,
)
from src.api.routes._agent_cache import invalidate_agent_cache
from src.connectors.contracts import (
    ProviderContractError,
    auth_verification_tool,
    contract_tools,
    validate_provider_contract,
)
from src.connectors.loader import catalog_connection_registry_name, register_catalog_connection
from src.connectors.registry import connector_registry
from src.core.crypto import encrypt_credential
from src.domains.auto_subagent import generate_subagent_for_connection
from src.domains.loader import register_db_domain
from src.domains.registry import domain_registry
from src.models.connector_catalog import ConnectorCatalogEntry
from src.models.domain import Domain
from src.models.domain_catalog_connection import DomainCatalogConnection
from src.schemas.domain_catalog_connection import (
    CatalogToolTestRequest,
    CatalogToolTestResult,
    DomainCatalogConnectionOut,
    DomainCatalogConnectionTestResult,
    DomainCatalogConnectionUpsertRequest,
    McpToolBindingsUpdateRequest,
    SubagentPrefillResult,
)

log = structlog.get_logger(__name__)

router = APIRouter(
    prefix="/domains/{domain}/catalog-connections", tags=["domain-catalog-connections"]
)

_ALLOWED_AUTH = frozenset({"api_key", "login_password", "none"})
_SAFE_TOOL_PREFIXES = ("get_", "list_", "search_", "find_", "read_", "whoami", "me")


def _connection_test_failure(exc: Exception) -> tuple[str, str, bool]:
    """Classify a connection probe without leaking provider error details."""
    if isinstance(exc, ProviderContractError):
        return (
            "contract_failed",
            "The server responded, but its available tools do not satisfy the provider contract.",
            False,
        )

    message = str(exc).lower()
    if "expired" in message or "refresh" in message:
        return "expired", "Authentication has expired. Reconnect this MCP server to continue.", True
    if any(
        marker in message
        for marker in ("unauthor", "forbidden", "401", "403", "credential", "login failed")
    ):
        return (
            "unauthorized",
            "Authentication was rejected. Reconnect this MCP server to continue.",
            True,
        )
    return (
        "unavailable",
        "The MCP server could not be reached or did not respond correctly. Try again shortly.",
        False,
    )


def _require_known_domain(domain: str) -> None:
    if domain not in domain_registry.names():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown domain {domain!r}; registered: {domain_registry.names()}",
        )


def _require_scope(domain: str, user: CurrentUser) -> None:
    if not user.can_administer(domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"not authorized for domain {domain!r}",
        )


async def _bind_first_connection_as_domain_default(
    session: SessionDep,
    *,
    domain: str,
    connection: DomainCatalogConnection,
) -> Domain | None:
    """Make a verified first MCP connection usable by existing subagents.

    Older multi-agent domains declare specialist tool names but no explicit
    connector_ref. Showing a connected server in Studio while leaving the
    domain's default connector empty makes those tools disappear at runtime.
    Auto-binding is safe only for an otherwise unbound domain; later
    connections remain explicit per-subagent routing choices.
    """
    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is None or domain_row.connector or domain_row.plugin:
        return domain_row

    domain_row.connector = catalog_connection_registry_name(
        domain, connection.catalog_entry_id, connection.id
    )
    await session.commit()
    await session.refresh(domain_row)
    return domain_row


def _out(
    row: DomainCatalogConnection,
    catalog: ConnectorCatalogEntry | None,
    *,
    created_subagent_name: str | None = None,
) -> DomainCatalogConnectionOut:
    return DomainCatalogConnectionOut(
        id=row.id,
        domain=row.domain,
        catalog_entry_id=row.catalog_entry_id,
        connection_name=row.connection_name
        or (catalog.display_name if catalog else row.catalog_entry_id),
        display_name=catalog.display_name if catalog else row.catalog_entry_id,
        category=catalog.category if catalog else "",
        kind=catalog.kind if catalog else "",
        icon_path=catalog.icon_path if catalog else "",
        auth_type=row.auth_type,
        status=row.status,
        enabled=row.enabled,
        identifier=row.identifier,
        has_password=bool(row.password_encrypted),
        has_api_key=bool(row.api_key_encrypted),
        mcp_url=row.mcp_url,
        auth_url=row.auth_url,
        disabled_tools=list(row.disabled_tools or []),
        created_at=row.created_at,
        updated_at=row.updated_at,
        created_subagent_name=created_subagent_name,
    )


async def _auto_create_subagent(
    domain: str,
    row: DomainCatalogConnection,
    cat: ConnectorCatalogEntry,
    session: SessionDep,
) -> str | None:
    """Best-effort: give the newly connected connection a routable subagent
    so the orchestrator has something to delegate to. Never raises — a
    failure here must not block the connection itself from being saved
    (credentials are already committed by the time this runs)."""
    try:
        client = connector_registry.resolve(
            catalog_connection_registry_name(domain, row.catalog_entry_id, row.id)
        )
        catalog_tools = await client.list_tools()
        tool_names = [t["name"] for t in catalog_tools if t.get("name")]

        domain_row = (
            await session.execute(select(Domain).where(Domain.name == domain))
        ).scalar_one_or_none()

        existing_names: list[str] = []
        if domain_row is not None:
            existing_names = [s.get("name", "") for s in (domain_row.subagents or [])]
            for subagent in domain_row.subagents or []:
                connector_ref = subagent.get("connector_ref") or {}
                if connector_ref.get("connection_id") == row.id:
                    return str(subagent.get("name") or "") or None
        else:
            plugin = domain_registry.resolve(domain)
            definition = getattr(plugin, "_definition", None)
            if definition is not None:
                existing_names = [s.name for s in definition.subagents]

        new_subagent = await generate_subagent_for_connection(cat, row, tool_names, existing_names)

        if domain_row is not None:
            # Plain sqlalchemy.JSON column — SQLAlchemy only detects a
            # reassignment, not an in-place .append() (see Domain model).
            domain_row.subagents = [
                *(domain_row.subagents or []),
                new_subagent.model_dump(mode="json"),
            ]
            await session.commit()
            await session.refresh(domain_row)
            register_db_domain(domain_row)
        else:
            # YAML-sourced domain: no DB row to persist to, so keep the
            # live in-process DomainDef in sync directly — same pattern
            # domain_config.py's common-agent-toggle handler uses for the
            # YAML case (definition mutated, no DB write).
            plugin = domain_registry.resolve(domain)
            definition = getattr(plugin, "_definition", None)
            if definition is not None:
                definition.subagents = [*definition.subagents, new_subagent]

        return new_subagent.name
    except Exception:
        log.warning(
            "auto_subagent_creation_failed",
            domain=domain,
            catalog_entry_id=row.catalog_entry_id,
            connection_id=row.id,
            exc_info=True,
        )
        return None


def _resolve_status(auth_type: str, *, has_secret: bool) -> str:
    if auth_type == "none":
        return "connected"
    if auth_type in ("api_key", "login_password") and has_secret:
        return "connected"
    return "pending"


@router.get("", summary="List catalog connections for a domain (credentials redacted)")
async def list_domain_catalog_connections(
    domain: str,
    user: CurrentUser,
    session: SessionDep,
) -> list[DomainCatalogConnectionOut]:
    _require_known_domain(domain)
    _require_scope(domain, user)

    result = await session.execute(
        select(DomainCatalogConnection)
        .where(DomainCatalogConnection.domain == domain)
        .order_by(DomainCatalogConnection.catalog_entry_id)
    )
    rows = list(result.scalars().all())
    if not rows:
        return []

    catalog_ids = {r.catalog_entry_id for r in rows}
    cat_result = await session.execute(
        select(ConnectorCatalogEntry).where(ConnectorCatalogEntry.id.in_(catalog_ids))
    )
    by_id = {c.id: c for c in cat_result.scalars().all()}
    return [_out(row, by_id.get(row.catalog_entry_id)) for row in rows]


@router.put("/tool-bindings", summary="Save contract-approved React MCP tool bindings")
async def update_mcp_tool_bindings(
    domain: str,
    body: McpToolBindingsUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> McpToolBindingsUpdateRequest:
    _require_known_domain(domain)
    _require_scope(domain, user)

    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="domain must be database-backed"
        )

    connection_ids = {binding.connection_id for binding in body.bindings}
    connections = {
        row.id: row
        for row in (
            await session.execute(
                select(DomainCatalogConnection).where(
                    DomainCatalogConnection.domain == domain,
                    DomainCatalogConnection.id.in_(connection_ids),
                )
            )
        ).scalars()
    }
    catalog_ids = {row.catalog_entry_id for row in connections.values()}
    catalogs = {
        row.id: row
        for row in (
            await session.execute(
                select(ConnectorCatalogEntry).where(ConnectorCatalogEntry.id.in_(catalog_ids))
            )
        ).scalars()
    }

    for binding in body.bindings:
        connection = connections.get(binding.connection_id)
        if connection is None or connection.catalog_entry_id != binding.catalog_entry_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="binding connection is not attached to this domain",
            )
        if connection.status != "connected" or not connection.enabled:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="binding connection is not agent-ready",
            )
        catalog = catalogs.get(binding.catalog_entry_id)
        if catalog is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="binding provider is unavailable",
            )
        client = connector_registry.resolve(
            catalog_connection_registry_name(
                domain, binding.catalog_entry_id, binding.connection_id
            )
        )
        approved = {
            tool.get("name")
            for tool in contract_tools(catalog.contract or {}, await client.list_tools())
        }
        if binding.source_tool not in approved:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"tool {binding.source_tool!r} is not approved by the provider contract",
            )

    domain_row.mcp_tool_bindings = [binding.model_dump() for binding in body.bindings]
    await session.commit()
    await session.refresh(domain_row)
    register_db_domain(domain_row)
    invalidate_agent_cache(http_request, domain)
    return body


@router.post(
    "/{connection_id}/prefill-subagent",
    summary="Create a deterministic scoped subagent from an MCP connection",
    response_model=SubagentPrefillResult,
)
async def prefill_subagent_from_connection(
    domain: str,
    connection_id: str,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> SubagentPrefillResult:
    """Create one specialist from the live, contract-approved tool list.

    No model is invoked here. The generated definition is a reviewable,
    connector-scoped starting point and is available to the next turn after
    the runtime cache is refreshed. React-mode domains must be explicitly
    switched to multi-agent mode first.
    """
    _require_known_domain(domain)
    _require_scope(domain, user)

    row = await session.get(DomainCatalogConnection, connection_id)
    if row is None or row.domain != domain:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="connection not found")
    if row.status != "connected" or not row.enabled:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="verify and enable this MCP connection before creating a subagent",
        )

    catalog = await session.get(ConnectorCatalogEntry, row.catalog_entry_id)
    if catalog is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="catalog provider not found"
        )

    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is not None and domain_row.agent_mode != "multi_agent":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="switch this domain to multi-agent mode before adding a scoped subagent",
        )

    before = {
        item.get("name", "")
        for item in ((domain_row.subagents if domain_row is not None else []) or [])
        if isinstance(item, dict)
    }
    name = await _auto_create_subagent(domain, row, catalog, session)
    if not name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="could not prefill a subagent from this connection's live tools",
        )
    invalidate_agent_cache(http_request, domain)
    return SubagentPrefillResult(subagent_name=name, already_exists=name in before)


@router.put("", summary="Connect or update a catalog connector for this domain")
async def upsert_domain_catalog_connection(
    domain: str,
    body: DomainCatalogConnectionUpsertRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> DomainCatalogConnectionOut:
    _require_known_domain(domain)
    _require_scope(domain, user)

    if body.auth_type not in _ALLOWED_AUTH:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"auth_type must be one of {sorted(_ALLOWED_AUTH)}",
        )

    cat = await session.get(ConnectorCatalogEntry, body.catalog_entry_id)
    if cat is None or not cat.enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown or disabled catalog entry {body.catalog_entry_id!r}",
        )

    row: DomainCatalogConnection | None = None
    if body.connection_id:
        row = await session.get(DomainCatalogConnection, body.connection_id)
        if row is None or row.domain != domain:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"no connection {body.connection_id!r} for domain {domain!r}",
            )

    if cat.kind == "mcp_custom" and not body.mcp_url.strip() and (row is None or not row.mcp_url):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="mcp_url is required for Custom MCP",
        )

    is_new = row is None
    now = datetime.utcnow()

    if is_new:
        # connection_id omitted means "add another connection" — always a
        # new row, even if this domain already has other connections to the
        # same catalog_entry_id. See DomainCatalogConnection's docstring.
        row = DomainCatalogConnection(
            domain=domain,
            catalog_entry_id=body.catalog_entry_id,
            connection_name=body.connection_name.strip() or cat.display_name,
            created_by_user_id=user.id,
            created_at=now,
            updated_at=now,
        )
        session.add(row)

    assert row is not None
    if body.connection_name.strip():
        row.connection_name = body.connection_name.strip()
    row.auth_type = body.auth_type
    row.identifier = body.identifier.strip()
    row.updated_at = now
    if body.mcp_url.strip():
        from src.connectors.loader import _normalize_url

        row.mcp_url = _normalize_url(body.mcp_url.strip())
    if body.auth_url.strip():
        from src.connectors.loader import _normalize_url

        row.auth_url = _normalize_url(body.auth_url.strip())
    if body.disabled_tools is not None:
        row.disabled_tools = list(body.disabled_tools)
    if body.enabled is not None:
        row.enabled = body.enabled
    elif (
        not is_new
        and not row.enabled
        and any(
            (
                body.mcp_url.strip(),
                body.auth_url.strip(),
                body.identifier.strip(),
                body.password,
                body.api_key,
            )
        )
    ):
        # Saving connection/auth settings is an intentional reconnect attempt.
        # Keep an explicit Disable toggle authoritative (the branch above).
        row.enabled = True

    if body.password:
        row.password_encrypted = encrypt_credential(body.password)
    elif body.clear_password:
        row.password_encrypted = ""

    if body.api_key:
        row.api_key_encrypted = encrypt_credential(body.api_key)
    elif body.clear_api_key:
        row.api_key_encrypted = ""

    has_password = bool(row.password_encrypted)
    has_api_key = bool(row.api_key_encrypted)

    if body.auth_type == "api_key" and not has_api_key:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="api_key is required for api_key auth",
        )
    if body.auth_type == "login_password":
        if not row.identifier:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="identifier is required for login_password auth",
            )
        if is_new and not has_password:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="password is required for login_password auth",
            )

    has_secret = has_password or has_api_key
    row.status = _resolve_status(body.auth_type, has_secret=has_secret)

    await session.commit()
    await session.refresh(row)

    # Live-register into ConnectorRegistry so a subagent's connector_ref can
    # resolve this connection without a process restart. SaaS catalog entries
    # keep their official MCP URL on the catalog row, not the domain credential
    # row, so it must be passed explicitly here.
    register_catalog_connection(row, catalog_mcp_url=cat.mcp_url)

    # A saved credential is not enough to make a connection agent-ready. The
    # provider contract is the super-admin-owned capability boundary, so an
    # incomplete OAuth grant or wrong MCP endpoint stays unavailable instead
    # of becoming a tool the model discovers only after it has promised work.
    registry_name = catalog_connection_registry_name(domain, row.catalog_entry_id, row.id)
    try:
        client = connector_registry.resolve(registry_name)
        live_tools = await client.list_tools(refresh=True)
        validate_provider_contract(cat.contract or {}, live_tools)
    except Exception as exc:
        row.status = "pending"
        row.enabled = False
        await session.commit()
        await session.refresh(row)
        connector_registry.unregister(registry_name)
        detail = str(exc)
        if isinstance(exc, ProviderContractError):
            detail = f"Provider contract validation failed: {detail}"
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Connection is not agent-ready. {detail}",
        ) from exc

    # A first verified server is the default source for legacy/static
    # subagent tool assignments. Additional servers still require explicit
    # subagent routing, so connection growth cannot silently change scope.
    created_subagent_name: str | None = None

    # The registry entry above is new, but a ConfigDomainPlugin may already
    # hold subagent tool wrappers built against the previous McpClient. Merely
    # invalidating AgentRuntime's compiled graph cache would rebuild from the
    # same plugin and keep sending requests through the old credential/session.
    # Re-registering the DB domain creates a fresh plugin whose tools resolve
    # the newly registered connection on the next turn.
    domain_row = await _bind_first_connection_as_domain_default(
        session, domain=domain, connection=row
    )
    if domain_row is not None:
        register_db_domain(domain_row)

    # Without this, a domain whose agent is already cached (AgentRuntime,
    # src/agents/runtime.py) keeps running with whatever tools existed at
    # last build — connecting/editing a server here would be invisible to
    # chat until the process restarted.
    invalidate_agent_cache(http_request, domain)

    return _out(row, cat, created_subagent_name=created_subagent_name)


@router.delete(
    "/{connection_id}",
    summary="Disconnect a catalog connector connection from this domain",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_domain_catalog_connection(
    domain: str,
    connection_id: str,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)

    rows_to_delete: list[DomainCatalogConnection] = []
    row = await session.get(DomainCatalogConnection, connection_id)
    if row is not None and row.domain == domain:
        rows_to_delete.append(row)
    else:
        stmt = select(DomainCatalogConnection).where(
            DomainCatalogConnection.domain == domain,
            or_(
                DomainCatalogConnection.catalog_entry_id == connection_id,
                DomainCatalogConnection.connection_name == connection_id,
            ),
        )
        res = await session.execute(stmt)
        rows_to_delete.extend(res.scalars().all())

    for r in rows_to_delete:
        reg_name = catalog_connection_registry_name(domain, r.catalog_entry_id, r.id)
        connector_registry.unregister(reg_name)
        await session.delete(r)

    stmt_domain = select(Domain).where(Domain.name == domain)
    domain_row = (await session.execute(stmt_domain)).scalar_one_or_none()
    if domain_row and (
        domain_row.connector == connection_id
        or any(r.catalog_entry_id == domain_row.connector for r in rows_to_delete)
    ):
        domain_row.connector = None

    try:
        plugin = domain_registry.resolve(domain)
        # _definition only exists on config-backed plugin implementations
        # (VanillaPlugin, generic_plugin's ConfigDomainPlugin), not the
        # DomainPlugin Protocol itself — hence getattr + broad except below.
        if getattr(plugin, "_definition", None) is not None and (
            plugin._definition.connector == connection_id  # type: ignore[attr-defined]
            or any(
                r.catalog_entry_id == plugin._definition.connector  # type: ignore[attr-defined]
                for r in rows_to_delete
            )
        ):
            plugin._definition.connector = None  # type: ignore[attr-defined]
    except Exception:
        pass

    if not rows_to_delete and (domain_row is None or domain_row.connector != connection_id):
        pass

    await session.commit()

    if domain_row is not None:
        # Drop tool wrappers that may still hold the disconnected client's
        # session before AgentRuntime builds the next graph.
        register_db_domain(domain_row)

    invalidate_agent_cache(http_request, domain)


@router.post(
    "/{connection_id}/test",
    summary="Health check / test connection for a domain catalog connection",
    response_model=DomainCatalogConnectionTestResult,
)
async def test_domain_catalog_connection(
    domain: str,
    connection_id: str,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> DomainCatalogConnectionTestResult:
    _require_known_domain(domain)
    _require_scope(domain, user)

    row = await session.get(DomainCatalogConnection, connection_id)
    if row is None or row.domain != domain:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no connection {connection_id!r} for domain {domain!r}",
        )

    import os

    from src.connectors.loader import (
        _normalize_url,
        settings_from_catalog_connection_row,
    )
    from src.connectors.mcp_client import McpClient as _McpClient

    # 1. Row-level override (user-supplied URL for mcp_custom entries)
    mcp_url = row.mcp_url
    # 2. Catalog entry's authoritative official MCP URL (saas entries)
    if not mcp_url:
        catalog_entry = await session.get(ConnectorCatalogEntry, row.catalog_entry_id)
        if catalog_entry:
            mcp_url = catalog_entry.mcp_url
    # 3. Per-connector env var override
    if not mcp_url:
        env_var = f"{row.catalog_entry_id.upper().replace('-', '_')}_MCP_URL"
        mcp_url = os.environ.get(env_var, "")

    mcp_url = _normalize_url(mcp_url)
    if not mcp_url:
        return DomainCatalogConnectionTestResult(
            ok=False,
            status="misconfigured",
            message="No MCP URL is configured for this connector. Set it in the catalog entry.",
        )

    try:
        settings = settings_from_catalog_connection_row(row)
        settings.URL = mcp_url

        from src.core.config import McpAuthType

        if settings.AUTH_TYPE == McpAuthType.LOGIN_PASSWORD and not settings.AUTH_URL:
            settings.AUTH_TYPE = McpAuthType.NONE

        fresh_client = _McpClient(settings)
        tools = await fresh_client.list_tools(refresh=True)
        catalog_entry = await session.get(ConnectorCatalogEntry, row.catalog_entry_id)
        contract = catalog_entry.contract if catalog_entry else {}
        validate_provider_contract(contract, tools)
        has_auth_verifier = bool(
            contract.get("auth_verification_tool") or contract.get("auth_verification_candidates")
        )
        if (
            settings.AUTH_TYPE == McpAuthType.NONE
            or (catalog_entry and catalog_entry.kind == "mcp_custom")
            or not has_auth_verifier
        ):
            verification_tool = "tools/list"
            message = (
                "No authentication is configured; live MCP tools were verified."
                if settings.AUTH_TYPE == McpAuthType.NONE
                else (
                    "Custom MCP credentials were accepted while discovering live tools."
                    if catalog_entry and catalog_entry.kind == "mcp_custom"
                    else "Live MCP tools were verified; this provider has no dedicated auth check configured."
                )
            )
        else:
            verification_tool = auth_verification_tool(contract, tools)
            await fresh_client.call_tool(verification_tool, {})
            message = f"Authentication and provider contract verified with {verification_tool}."
        # A successful verification is also the explicit reconnect action for
        # connections previously disabled after auth/contract failure.
        row.status = "connected"
        row.enabled = True
        await session.commit()
        await session.refresh(row)
        # Re-register with correct URL so future agent calls also work.
        register_catalog_connection(
            row, catalog_mcp_url=catalog_entry.mcp_url if catalog_entry else ""
        )
        domain_row = await _bind_first_connection_as_domain_default(
            session, domain=domain, connection=row
        )
        if domain_row is not None:
            register_db_domain(domain_row)
        invalidate_agent_cache(http_request, domain)
        return DomainCatalogConnectionTestResult(
            ok=True,
            status="healthy",
            message=message,
            tool_count=len(tools),
            verification_tool=verification_tool,
        )
    except Exception as exc:
        result_status, message, reconnect_required = _connection_test_failure(exc)
        if reconnect_required or result_status == "contract_failed":
            row.status = "pending"
            row.enabled = False
            connector_registry.unregister(
                catalog_connection_registry_name(domain, row.catalog_entry_id, row.id)
            )
            await session.commit()
        return DomainCatalogConnectionTestResult(
            ok=False,
            status=result_status,
            message=message,
            reconnect_required=reconnect_required,
        )


@router.post(
    "/{connection_id}/tools/test",
    summary="Execute a safe read-only MCP tool for connection diagnostics",
    response_model=CatalogToolTestResult,
)
async def test_catalog_tool(
    domain: str,
    connection_id: str,
    body: CatalogToolTestRequest,
    user: CurrentUser,
    session: SessionDep,
) -> CatalogToolTestResult:
    """Run one read-only live tool without involving an LLM or agent graph."""
    _require_known_domain(domain)
    _require_scope(domain, user)
    row = await session.get(DomainCatalogConnection, connection_id)
    if row is None or row.domain != domain:
        raise HTTPException(status_code=404, detail="connection was not found")
    if row.status != "connected" or not row.enabled:
        raise HTTPException(
            status_code=409, detail="verify and reconnect this server before testing a tool"
        )
    tool_name = body.tool_name.strip()
    if not tool_name.casefold().startswith(_SAFE_TOOL_PREFIXES):
        raise HTTPException(
            status_code=422,
            detail="Only read-only tools can be run from Studio. Use chat with approval for actions that change data.",
        )
    registry_name = catalog_connection_registry_name(domain, row.catalog_entry_id, row.id)
    try:
        client = connector_registry.resolve(registry_name)
        catalog = {tool.get("name") for tool in await client.list_tools()}
        if tool_name not in catalog:
            raise HTTPException(
                status_code=404, detail="tool is no longer available on this server"
            )
        result = await client.call_tool(tool_name, body.arguments)
    except HTTPException:
        raise
    except Exception as exc:
        _status, message, _reconnect = _connection_test_failure(exc)
        return CatalogToolTestResult(ok=False, message=message)
    return CatalogToolTestResult(
        ok=True,
        output=json.dumps(result, default=str)[:4000],
        message="Tool completed.",
    )
