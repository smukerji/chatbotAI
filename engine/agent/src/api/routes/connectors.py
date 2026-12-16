"""Connector management: lists registered connectors' live tool catalogs
(used by the domain-creation form so an admin picks real tool names for a
subagent instead of typing strings that may not exist), and lets a
super-admin attach a brand-new MCP server — with its own credentials — to
the harness, live, no restart (see connectors/loader.py's
register_db_connector, called both here and at startup for every existing
row, same pattern as domain_admin.py's register_db_domain).
"""

from __future__ import annotations

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep, require_super_admin
from src.api.routes._agent_cache import invalidate_agent_cache
from src.connectors.loader import (
    lazy_register_catalog_connection,
    register_db_connector,
    settings_from_connector_row,
)
from src.connectors.mcp_client import McpClient
from src.connectors.registry import UnknownConnectorError, connector_registry
from src.core.crypto import encrypt_credential, needs_reencrypt, reencrypt_credential
from src.domains.config_audit import record_config_audit
from src.domains.registry import domain_registry
from src.models.connector import Connector
from src.plugins.registry import plugin_registry
from src.schemas.connectors import (
    ConnectorCreateRequest,
    ConnectorSummaryResponse,
    ConnectorTestResult,
    ConnectorToolOut,
    ConnectorUpdateRequest,
    ReencryptResult,
)

# Connectors aren't domain-scoped the way skills/rules are, but
# DomainConfigAudit.domain is non-nullable — "" reads as "harness-level, not
# tied to one domain" and keeps every config mutation in one audit trail
# rather than starting a parallel table for connectors alone.
_AUDIT_DOMAIN = ""

_CREDENTIAL_FIELDS = frozenset({"password", "api_key"})

log = structlog.get_logger(__name__)

router = APIRouter(
    prefix="/connectors", tags=["connectors"], dependencies=[Depends(require_super_admin)]
)


def _audit_fields(row: Connector) -> dict[str, object]:
    """Auditable view of a connector — credentials reduced to booleans.

    Never put ciphertext (let alone plaintext) in the audit trail: the audit
    table is readable by anyone who can read domain config, and encryption at
    rest is pointless if the same secret is copied beside it in cleartext-
    adjacent form. Whether a credential is *set*, and when it *changed*, is
    the auditable fact; its value is not.
    """
    return {
        "name": row.name,
        "url": row.url,
        "auth_type": row.auth_type,
        "auth_url": row.auth_url,
        "refresh_url": row.refresh_url,
        "identifier": row.identifier,
        "business_id": row.business_id,
        "has_password": bool(row.password_encrypted),
        "has_api_key": bool(row.api_key_encrypted),
    }


def _summary(row: Connector) -> ConnectorSummaryResponse:
    return ConnectorSummaryResponse(
        id=row.id,
        name=row.name,
        url=row.url,
        auth_type=row.auth_type,
        auth_url=row.auth_url,
        refresh_url=row.refresh_url,
        identifier=row.identifier,
        has_password=bool(row.password_encrypted),
        has_api_key=bool(row.api_key_encrypted),
        business_id=row.business_id,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@router.get("", summary="List registered connector names")
async def list_connectors() -> list[str]:
    return connector_registry.names()


@router.get("/{name}/tools", summary="List a connector's live tool catalog")
async def list_connector_tools(name: str, session: SessionDep) -> list[ConnectorToolOut]:
    await lazy_register_catalog_connection(session, name)
    try:
        client = connector_registry.resolve(name)
    except UnknownConnectorError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    tools = await client.list_tools()
    return [
        ConnectorToolOut(
            name=t["name"],
            description=t.get("description") or "",
            input_schema=t.get("inputSchema") or {},
        )
        for t in tools
        if "name" in t
    ]


@router.get("/managed", summary="List DB-created connectors (full detail, credentials redacted)")
async def list_managed_connectors(
    _user: CurrentUser, session: SessionDep
) -> list[ConnectorSummaryResponse]:
    result = await session.execute(select(Connector).order_by(Connector.name))
    rows = list(result.scalars().all())

    # Self-heal the registry: a row written by another worker (the Dockerfile
    # runs --workers 4) or by an earlier process is in the database but absent
    # from *this* process's registry until a restart. That gap is invisible
    # here but breaks GET /connectors/{name}/tools, so every tool picker
    # renders empty while the connector looks fine.
    known = set(connector_registry.names())
    for row in rows:
        if row.name not in known:
            log.info("connector_registry_backfilled", connector=row.name)
            register_db_connector(row)

    return [_summary(row) for row in rows]


async def _db_connector_names(session: SessionDep) -> set[str]:
    result = await session.execute(select(Connector.name))
    return set(result.scalars().all())


@router.post("/managed", summary="Attach a new MCP server as a connector")
async def create_connector(
    request: ConnectorCreateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
    adopt: bool = False,
) -> ConnectorSummaryResponse:
    # connector_registry.names() reflects both YAML-loaded and DB connectors
    # (both register into the same ConnectorRegistry), so one check covers
    # both sources — but they are not the same kind of conflict.
    #
    # A DB-vs-DB name clash is a genuine conflict: two rows can't share a
    # name. A clash with a YAML-only connector is different — it's exactly
    # what migrating config/connectors.yaml into the dashboard looks like,
    # and rejecting it outright made that migration impossible (there was no
    # way to create the row that supersedes the YAML entry). `adopt=true`
    # permits precisely that case.
    #
    # Adoption is safe because main.py loads YAML first and DB second, and
    # ConnectorRegistry.register_client overwrites by name — so the DB row
    # transparently takes over on the next boot, with the YAML entry staying
    # as a fallback until it's deleted.
    if request.name in await _db_connector_names(session):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a connector named {request.name!r} already exists",
        )
    if request.name in connector_registry.names() and not adopt:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"a YAML-defined connector named {request.name!r} already exists; "
                "resend with adopt=true to supersede it with a database-managed "
                "connector (the YAML entry stays as a fallback until you remove it)"
            ),
        )

    row = Connector(
        name=request.name,
        url=request.url,
        auth_type=request.auth_type,
        auth_url=request.auth_url,
        refresh_url=request.refresh_url,
        identifier=request.identifier,
        password_encrypted=encrypt_credential(request.password),
        api_key_encrypted=encrypt_credential(request.api_key),
        business_id=request.business_id,
        created_by_user_id=user.id,
    )
    session.add(row)
    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="connector",
        resource_id=request.name,
        action="adopt" if adopt else "create",
        after=_audit_fields(row),
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(row)

    # Register immediately so the connector is usable in this same process
    # right away — not just on the next restart.
    register_db_connector(row)

    # adopt=True can supersede a YAML-defined connector a domain already
    # references by name — invalidate so any cached agent for that domain
    # picks up the newly adopted (DB-managed) client instead of the stale one.
    for referencing_domain in _referencing_domains(row.name):
        invalidate_agent_cache(http_request, referencing_domain)

    return _summary(row)


@router.put(
    "/managed/{connector_id}",
    summary="Update a connector — including rotating its credentials",
)
async def update_connector(
    connector_id: str,
    request: ConnectorUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> ConnectorSummaryResponse:
    """Without this, a credential in use could not be changed at all: there
    was no update route, and DELETE refuses while any domain references the
    connector — so rotating a leaked password meant editing the database by
    hand."""
    row = await session.get(Connector, connector_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="connector not found")

    before = _audit_fields(row)

    for field in ("url", "auth_type", "auth_url", "refresh_url", "identifier", "business_id"):
        value = getattr(request, field)
        if value is not None:
            setattr(row, field, value)

    # Empty means "unchanged" so an admin editing a URL needn't re-type a
    # password they can't read back; clear_* is the explicit way to unset.
    if request.password:
        row.password_encrypted = encrypt_credential(request.password)
    elif request.clear_password:
        row.password_encrypted = ""
    if request.api_key:
        row.api_key_encrypted = encrypt_credential(request.api_key)
    elif request.clear_api_key:
        row.api_key_encrypted = ""

    after = _audit_fields(row)
    changed = sorted(k for k in after if before[k] != after[k])
    # A rotation replaces one secret with another, so every visible field
    # (including has_password) is unchanged — without this, the single most
    # security-relevant action would leave no trace in the audit trail.
    if request.password:
        changed.append("password")
    if request.api_key:
        changed.append("api_key")
    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="connector",
        resource_id=row.name,
        action="update",
        before=before,
        after={**after, "changed_fields": changed},
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(row)

    # Re-register so the change takes effect in this process immediately,
    # matching create's no-restart guarantee. Without this, a rotated
    # credential would keep failing until the next deploy — the exact
    # emergency this route exists to handle.
    register_db_connector(row)

    # Every domain bound to this connector must rebuild its cached agent
    # against the fresh client (new URL/credentials/tool catalog) — without
    # this a rotated credential fixes the registry but chat keeps using the
    # stale cached agent until restart.
    for referencing_domain in _referencing_domains(row.name):
        invalidate_agent_cache(http_request, referencing_domain)

    return _summary(row)


@router.post(
    "/managed/reencrypt",
    summary="Re-encrypt every stored credential under the current encryption key",
)
async def reencrypt_connector_credentials(
    user: CurrentUser, session: SessionDep
) -> ReencryptResult:
    """Second half of an encryption-key rotation. Set the new key as
    SECURITY_CREDENTIAL_ENCRYPTION_KEY and the old one as
    SECURITY_CREDENTIAL_ENCRYPTION_KEY_PREVIOUS (both readable, see
    core/crypto.py), then call this to migrate stored rows onto the new key.

    Idempotent — safe to re-run. When remaining_on_previous_key reaches zero,
    the previous key can be retired without losing any credential.
    """
    result = await session.execute(select(Connector))
    rows = list(result.scalars().all())

    reencrypted = already_current = unreadable = 0
    for row in rows:
        for field in _CREDENTIAL_FIELDS:
            attr = f"{field}_encrypted"
            ciphertext = getattr(row, attr)
            if not ciphertext:
                continue
            if not needs_reencrypt(ciphertext):
                already_current += 1
                continue
            try:
                setattr(row, attr, reencrypt_credential(ciphertext))
            except Exception:
                # Decrypts under neither key — surfaced in the result rather
                # than raising, so one unrecoverable row can't block
                # migrating every other connector.
                log.exception("connector_credential_unreadable", connector=row.name, field=field)
                unreadable += 1
                continue
            reencrypted += 1

    remaining = sum(
        1
        for row in rows
        for field in _CREDENTIAL_FIELDS
        if needs_reencrypt(getattr(row, f"{field}_encrypted"))
    )

    if reencrypted:
        await record_config_audit(
            session,
            domain=_AUDIT_DOMAIN,
            resource_type="connector",
            resource_id="*",
            action="reencrypt",
            after={"reencrypted": reencrypted, "unreadable": unreadable},
            user_id=user.id,
        )
    await session.commit()

    # Rebuild every client so in-process connectors hold credentials read
    # through the current key.
    for row in rows:
        register_db_connector(row)

    return ReencryptResult(
        reencrypted=reencrypted,
        already_current=already_current,
        unreadable=unreadable,
        remaining_on_previous_key=remaining,
    )


@router.post(
    "/managed/{connector_id}/test",
    summary="Verify a connector's credentials work by calling tools/list against its real MCP server",
)
async def test_connector(
    connector_id: str, _user: CurrentUser, session: SessionDep
) -> ConnectorTestResult:
    row = await session.get(Connector, connector_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="connector not found")

    client = McpClient(settings_from_connector_row(row))
    try:
        tools = await client.list_tools()
    except Exception as exc:
        return ConnectorTestResult(ok=False, message=str(exc))

    # Register on success, so a connector that demonstrably works becomes
    # usable immediately. Create/update already register, but a row written by
    # an *earlier* process (or before a failed fix) is absent from this one's
    # registry until a restart — which showed up as "test says 42 tools" while
    # GET /connectors/{name}/tools 404s and every tool picker renders empty.
    register_db_connector(row)

    return ConnectorTestResult(ok=True, message="Connected successfully", tool_count=len(tools))


def _referencing_domains(connector_name: str) -> list[str]:
    """Every live domain (YAML or DB-sourced — domain_registry holds both)
    whose declared connector is the one being deleted. Checking the live
    registry rather than just querying the Domain table also catches YAML
    domains, which have no DB row at all."""
    referencing = []
    for name in domain_registry.names():
        plugin = domain_registry.resolve(name)
        if connector_name in plugin.connectors():
            referencing.append(name)
    return referencing


@router.delete("/managed/{connector_id}", summary="Delete a DB-created connector")
async def delete_connector(connector_id: str, user: CurrentUser, session: SessionDep) -> None:
    row = await session.get(Connector, connector_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="connector not found")

    referencing = _referencing_domains(row.name)
    if referencing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"connector {row.name!r} is still used by domain(s): {referencing}; "
                "repoint or delete those domains first"
            ),
        )

    # Wrappers depend on a connector just as domains do — a wrapper whose
    # connector vanished maps standard names onto nothing.
    dependent_plugins = plugin_registry.referencing_connector(row.name)
    if dependent_plugins:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"connector {row.name!r} is still used by plugin(s): {dependent_plugins}; "
                "repoint or delete those plugins first"
            ),
        )

    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="connector",
        resource_id=row.name,
        action="delete",
        before=_audit_fields(row),
        user_id=user.id,
    )
    await session.delete(row)
    await session.commit()
    connector_registry.unregister(row.name)
