"""Load connector_catalog.json and upsert into the connector_catalog table."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from src.models.connector_catalog import ConnectorCatalogEntry

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

_JSON_PATH = Path(__file__).resolve().parents[2] / "data" / "connector_catalog.json"


def load_catalog_seed_entries() -> list[dict[str, Any]]:
    raw = json.loads(_JSON_PATH.read_text(encoding="utf-8"))
    if not isinstance(raw, list):
        raise ValueError("connector_catalog.json must be a JSON array")
    return raw


async def seed_connector_catalog(session: AsyncSession) -> list[ConnectorCatalogEntry]:
    """Idempotent upsert by id. Returns the rows after seed (enabled ones included)."""
    entries = load_catalog_seed_entries()
    results: list[ConnectorCatalogEntry] = []
    now = datetime.utcnow()

    for item in entries:
        entry_id = str(item["id"]).strip()
        if not entry_id:
            continue
        result = await session.execute(
            select(ConnectorCatalogEntry).where(ConnectorCatalogEntry.id == entry_id)
        )
        row = result.scalar_one_or_none()
        if row is None:
            row = ConnectorCatalogEntry(
                id=entry_id,
                display_name=str(item.get("display_name") or entry_id),
                description=str(item.get("description") or ""),
                category=str(item.get("category") or "general"),
                kind=str(item.get("kind") or "saas"),
                auth_type_hint=str(item.get("auth_type_hint") or "api_key"),
                mcp_url=str(item.get("mcp_url") or ""),
                icon_path=str(item.get("icon_path") or ""),
                popular_rank=int(item.get("popular_rank") or 99),
                enabled=bool(item.get("enabled", True)),
                contract=dict(item.get("contract") or {}),
                created_at=now,
                updated_at=now,
            )
            session.add(row)
        else:
            row.display_name = str(item.get("display_name") or row.display_name)
            row.description = str(item.get("description") or "")
            row.category = str(item.get("category") or "general")
            row.kind = str(item.get("kind") or "saas")
            row.auth_type_hint = str(item.get("auth_type_hint") or "api_key")
            row.mcp_url = str(item.get("mcp_url") or row.mcp_url)
            row.icon_path = str(item.get("icon_path") or "")
            row.popular_rank = int(item.get("popular_rank") or 99)
            row.enabled = bool(item.get("enabled", True))
            # A super-admin's edited contract takes precedence. Seed contracts
            # fill the older empty rows created before provider contracts existed.
            if not row.contract:
                row.contract = dict(item.get("contract") or {})
            row.updated_at = now
        results.append(row)

    await session.commit()
    for row in results:
        await session.refresh(row)
    return results
