"""Connector master catalog — browseable list for Create Domain, and (for
super_admin) the place to add a brand-new provider (SaaS or custom MCP) to
that list, not just configure credentials for the pre-seeded ones.
"""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep, require_super_admin
from src.connectors.catalog_seed import seed_connector_catalog
from src.models.connector_catalog import ConnectorCatalogEntry
from src.models.user import User  # noqa: TC001 — used in FastAPI Depends() annotations
from src.schemas.connector_catalog import (
    ConnectorCatalogCreateRequest,
    ConnectorCatalogItem,
    ConnectorCatalogSeedResponse,
    ConnectorCatalogUpdateRequest,
    ProviderContract,
)

router = APIRouter(prefix="/connectors", tags=["connectors"])


def _item(row: ConnectorCatalogEntry) -> ConnectorCatalogItem:
    return ConnectorCatalogItem(
        id=row.id,
        display_name=row.display_name,
        description=row.description,
        category=row.category,
        kind=row.kind,
        auth_type_hint=row.auth_type_hint,
        mcp_url=row.mcp_url,
        icon_path=row.icon_path,
        popular_rank=row.popular_rank,
        enabled=row.enabled,
        contract=ProviderContract.model_validate(row.contract or {}),
    )


@router.get(
    "/catalog",
    summary="Master list of connectors (SaaS + custom MCP) for domain wizards",
)
async def list_connector_catalog(
    _user: CurrentUser,
    session: SessionDep,
) -> list[ConnectorCatalogItem]:
    result = await session.execute(
        select(ConnectorCatalogEntry)
        .where(ConnectorCatalogEntry.enabled.is_(True))
        .order_by(ConnectorCatalogEntry.popular_rank, ConnectorCatalogEntry.display_name)
    )
    return [_item(row) for row in result.scalars().all()]


@router.post(
    "/catalog/seed",
    summary="Upsert connector catalog rows from bundled JSON (super_admin)",
)
async def seed_catalog(
    session: SessionDep,
    _user: User = Depends(require_super_admin),
) -> ConnectorCatalogSeedResponse:
    rows = await seed_connector_catalog(session)
    items = [_item(row) for row in rows]
    return ConnectorCatalogSeedResponse(seeded=len(items), items=items)


@router.get(
    "/catalog/admin",
    summary="Full connector catalog including disabled entries (super_admin)",
)
async def list_connector_catalog_admin(
    session: SessionDep,
    _user: User = Depends(require_super_admin),
) -> list[ConnectorCatalogItem]:
    result = await session.execute(
        select(ConnectorCatalogEntry).order_by(
            ConnectorCatalogEntry.popular_rank, ConnectorCatalogEntry.display_name
        )
    )
    return [_item(row) for row in result.scalars().all()]


@router.post(
    "/catalog",
    summary="Add a new provider (SaaS or custom MCP) to the catalog (super_admin)",
)
async def create_connector_catalog_entry(
    request: ConnectorCatalogCreateRequest,
    session: SessionDep,
    _user: User = Depends(require_super_admin),
) -> ConnectorCatalogItem:
    existing = await session.get(ConnectorCatalogEntry, request.id)
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a catalog entry with id {request.id!r} already exists",
        )

    now = datetime.utcnow()
    row = ConnectorCatalogEntry(
        id=request.id,
        display_name=request.display_name,
        description=request.description,
        category=request.category,
        kind=request.kind,
        auth_type_hint=request.auth_type_hint,
        icon_path=request.icon_path,
        popular_rank=request.popular_rank,
        enabled=request.enabled,
        contract=request.contract.model_dump(),
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _item(row)


@router.put(
    "/catalog/{catalog_entry_id}",
    summary="Update a catalog entry (super_admin)",
)
async def update_connector_catalog_entry(
    catalog_entry_id: str,
    request: ConnectorCatalogUpdateRequest,
    session: SessionDep,
    _user: User = Depends(require_super_admin),
) -> ConnectorCatalogItem:
    row = await session.get(ConnectorCatalogEntry, catalog_entry_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="catalog entry not found")

    if request.display_name is not None:
        row.display_name = request.display_name
    if request.description is not None:
        row.description = request.description
    if request.category is not None:
        row.category = request.category
    if request.kind is not None:
        row.kind = request.kind
    if request.auth_type_hint is not None:
        row.auth_type_hint = request.auth_type_hint
    if request.icon_path is not None:
        row.icon_path = request.icon_path
    if request.popular_rank is not None:
        row.popular_rank = request.popular_rank
    if request.enabled is not None:
        row.enabled = request.enabled
    if request.contract is not None:
        row.contract = request.contract.model_dump()
    row.updated_at = datetime.utcnow()

    await session.commit()
    await session.refresh(row)
    return _item(row)


@router.delete(
    "/catalog/{catalog_entry_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a catalog entry (super_admin)",
)
async def delete_connector_catalog_entry(
    catalog_entry_id: str,
    session: SessionDep,
    _user: User = Depends(require_super_admin),
) -> None:
    row = await session.get(ConnectorCatalogEntry, catalog_entry_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="catalog entry not found")
    # No hard-block on delete even if domains still hold a
    # DomainCatalogConnection referencing this id — those rows just show
    # catalog_entry_id as their own display_name fallback (see
    # domain_catalog_connections.py's _out).
    await session.delete(row)
    await session.commit()
