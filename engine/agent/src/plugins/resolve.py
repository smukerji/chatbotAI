"""Turn a wrapper plugin into the StructuredTools an agent actually calls.

This is the seam where standard names become real calls: the agent sees
`create_appointment`, the wire sees whatever this backend named it. Everything
above this point (subagents, prompts, gating) is written once against standard
names and never learns any single backend's vocabulary.

Deliberately thin — the actual tool building stays in connectors/dynamic_tools
so a wrapper tool and a plain connector tool are the same kind of object, built
by the same code, with the same per-turn caching.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from src.connectors.dynamic_tools import _make_tool

if TYPE_CHECKING:
    from langchain_core.tools import StructuredTool

    from src.connectors.registry import ConnectorClient
    from src.plugins.schema import WrapperPluginDef


async def resolve_plugin_tools(
    definition: WrapperPluginDef, client: ConnectorClient
) -> list[StructuredTool]:
    """Build this wrapper's tools, exposed under standard names.

    Raises ValueError if a mapped backend tool isn't in the connector's live
    catalog — the same fail-loudly-at-build-time posture resolve_mcp_tools
    takes, so a bad mapping never reaches a conversation.
    """
    catalog = {t["name"]: t for t in await client.list_tools()}
    tools: list[StructuredTool] = []

    for standard_name, mapping in definition.tool_map.items():
        tool_def = catalog.get(mapping.backend_tool)
        if tool_def is None:
            raise ValueError(
                f"wrapper {definition.name!r} maps {standard_name!r} to "
                f"{mapping.backend_tool!r}, which connector {definition.connector!r} "
                f"does not expose. Available: {sorted(catalog)}"
            )
        tools.append(
            _make_tool(
                client,
                tool_def,
                business_id=client.business_id,
                expose_as=standard_name,
                description_override=mapping.description_override or None,
            )
        )

    for custom in definition.custom_tools:
        tool_def = catalog.get(custom.backend_tool)
        if tool_def is None:
            raise ValueError(
                f"wrapper {definition.name!r} declares custom tool "
                f"{custom.backend_tool!r}, which connector {definition.connector!r} "
                f"does not expose. Available: {sorted(catalog)}"
            )
        # Custom tools keep their backend name: there is no standard name to
        # map them onto, and renaming them would invent a second vocabulary
        # nobody can look up.
        tools.append(
            _make_tool(
                client,
                tool_def,
                business_id=client.business_id,
                description_override=custom.description_override or None,
            )
        )

    return tools
