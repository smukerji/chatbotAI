"""Resolve a domain's connector tools, with or without a wrapper plugin.

Both plugin types (ConfigDomainPlugin, VanillaDomainPlugin) route through here
so "what does `create_appointment` mean for this domain" has exactly one
answer, rather than two implementations that can drift.

Without a wrapper, tool names are backend names and resolve directly. With one,
they are STANDARD names the wrapper maps onto this backend — which is what lets
the same subagents and prompts drive any conforming backend.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from src.connectors.dynamic_tools import resolve_mcp_tools
from src.plugins.registry import UnknownPluginError, plugin_registry
from src.plugins.resolve import resolve_plugin_tools

if TYPE_CHECKING:
    from langchain_core.tools import StructuredTool

    from src.connectors.registry import ConnectorClient

log = structlog.get_logger(__name__)


async def resolve_domain_tools(
    *,
    domain: str,
    plugin_name: str | None,
    client: ConnectorClient | None,
    requested: list[str],
) -> list[StructuredTool]:
    """Tools for `requested`, resolved through `plugin_name` when set.

    `requested` is filtered against what the wrapper exposes, so a subagent
    asking for three of the wrapper's twelve tools gets three — the wrapper
    defines the vocabulary, the domain picks from it.

    Names the wrapper doesn't supply fall through to the connector directly, so
    a domain can use standard tools *and* a raw backend tool without needing a
    second connector. A name neither can supply raises, matching
    resolve_mcp_tools' fail-at-build-time posture.
    """
    if client is None or not requested:
        return []

    if plugin_name is None:
        return list(await resolve_mcp_tools(client, requested, business_id=client.business_id))

    try:
        wrapper = plugin_registry.resolve(plugin_name)
    except UnknownPluginError:
        # Degrade to direct resolution rather than breaking every turn: the
        # names may still be valid backend names, and a missing wrapper is an
        # admin/config problem better surfaced by conformance checks than by a
        # dead domain.
        log.warning("domain_plugin_missing", domain=domain, plugin=plugin_name)
        return list(await resolve_mcp_tools(client, requested, business_id=client.business_id))

    wrapper_tools = {t.name: t for t in await resolve_plugin_tools(wrapper, client)}

    selected: list[StructuredTool] = []
    passthrough: list[str] = []
    for name in requested:
        tool: StructuredTool | None = wrapper_tools.get(name)
        if tool is not None:
            selected.append(tool)
        else:
            passthrough.append(name)

    if passthrough:
        log.debug(
            "domain_tools_passthrough",
            domain=domain,
            plugin=plugin_name,
            tools=passthrough,
            reason="not supplied by wrapper; resolving as raw backend names",
        )
        selected.extend(await resolve_mcp_tools(client, passthrough, business_id=client.business_id))

    return selected


def effective_gated_tools(plugin_name: str | None, declared: list[str]) -> list[str]:
    """Union of a subagent's own interrupt_on and the wrapper's gating.

    Union, not override: the wrapper gates `create_appointment` because a
    booking is a real-world commitment, and a domain must not be able to
    quietly un-gate a write by omitting it from interrupt_on.
    """
    if plugin_name is None:
        return list(declared)
    try:
        wrapper = plugin_registry.resolve(plugin_name)
    except UnknownPluginError:
        return list(declared)
    return sorted(set(declared) | set(wrapper.effective_gated_tools))
