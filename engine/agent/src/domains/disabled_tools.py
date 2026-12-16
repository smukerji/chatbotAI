"""Fetch a domain's DomainCatalogConnection.disabled_tools as a plain
{connection_id: set(tool_name)} dict — the shape
ConfigDomainPlugin.ensure_ready's disabled_tools_by_connection param expects.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import select

from src.models.domain_catalog_connection import DomainCatalogConnection

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


async def build_disabled_tools_by_connection(
    session: AsyncSession, *, domain: str
) -> dict[str, set[str]]:
    result = await session.execute(
        select(DomainCatalogConnection.id, DomainCatalogConnection.disabled_tools).where(
            DomainCatalogConnection.domain == domain
        )
    )
    return {row.id: set(row.disabled_tools or []) for row in result.all()}
