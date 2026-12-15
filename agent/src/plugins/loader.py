"""Load wrapper plugins from the database into the PluginRegistry.

Mirrors src/connectors/loader.py's DB half: one row -> one registered
definition, registered both at startup and immediately on create/update so a
new wrapper is usable in the same process without a restart.

Plugins must load BEFORE domains at boot: _build_plugin resolves a domain's
wrapper to find which connector it uses, so a domain loaded first would fall
back to its own `connector` field and silently lose the standard-name mapping.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from src.plugins.registry import PluginRegistry, plugin_registry
from src.plugins.schema import CustomTool, ToolMapping, WrapperPluginDef

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.models.plugin import PluginDefinition


def plugin_def_from_row(row: PluginDefinition) -> WrapperPluginDef:
    """Build the validated definition from a DB row. Validation (core
    coverage, gated names) runs here, so a row that predates a catalog change
    fails loudly at boot rather than mid-conversation."""
    return WrapperPluginDef(
        name=row.name,
        connector=row.connector,
        tool_map={
            standard: ToolMapping.model_validate(mapping)
            for standard, mapping in (row.tool_map or {}).items()
        },
        custom_tools=[CustomTool.model_validate(c) for c in (row.custom_tools or [])],
        gated_tools=list(row.gated_tools or []),
    )


def register_db_plugin(
    row: PluginDefinition, *, registry: PluginRegistry | None = None
) -> WrapperPluginDef:
    target = registry if registry is not None else plugin_registry
    return target.register(plugin_def_from_row(row))


async def load_db_plugins(
    session: AsyncSession, *, registry: PluginRegistry | None = None
) -> list[WrapperPluginDef]:
    """Load every stored wrapper at startup, before domains."""
    from sqlalchemy import select

    from src.models.plugin import PluginDefinition as PluginModel

    target = registry if registry is not None else plugin_registry
    result = await session.execute(select(PluginModel))
    return [register_db_plugin(row, registry=target) for row in result.scalars().all()]
