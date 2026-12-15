"""Check a wrapper against the standard contract AND the connector's live
catalog.

Schema validation (src/plugins/schema.py) can only check the wrapper against
itself — that it maps every core tool, that gated names are real. It cannot
know whether `create_booking` actually exists on the server. That requires a
live tools/list call, which is what this module does.

Doing it at registration turns a whole class of silent runtime failure into a
loud onboarding-time error: without it, a typo'd backend name surfaces as the
agent mysteriously lacking a capability mid-conversation.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from src.plugins.standard import get_standard_catalog

if TYPE_CHECKING:
    from src.connectors.registry import ConnectorClient
    from src.plugins.schema import WrapperPluginDef


@dataclass
class ConformanceReport:
    plugin: str
    connector: str
    mapped: list[str] = field(default_factory=list)
    """Standard tools this wrapper serves."""
    custom: list[str] = field(default_factory=list)
    missing_core: list[str] = field(default_factory=list)
    """Core standard tools with no mapping — a wrapper is non-conformant."""
    unknown_backend_tools: list[str] = field(default_factory=list)
    """Mapped backend tools the connector does not actually expose."""
    unmapped_optional: list[str] = field(default_factory=list)
    """Optional standard tools this backend could not serve. Informational —
    a salon with no price endpoint is fine, not broken."""

    @property
    def ok(self) -> bool:
        return not self.missing_core and not self.unknown_backend_tools

    def error_detail(self) -> str:
        problems = []
        if self.missing_core:
            problems.append(f"missing required core tool(s): {self.missing_core}")
        if self.unknown_backend_tools:
            problems.append(
                f"connector {self.connector!r} does not expose: {self.unknown_backend_tools}"
            )
        return "; ".join(problems)


async def check_conformance(
    definition: WrapperPluginDef, client: ConnectorClient
) -> ConformanceReport:
    """Validate `definition` against the standard catalog and `client`'s live
    tools/list. Never raises for a non-conformant wrapper — returns a report so
    the caller can surface every problem at once instead of one per attempt."""
    catalog = get_standard_catalog()
    live = {t["name"] for t in await client.list_tools()}

    report = ConformanceReport(plugin=definition.name, connector=definition.connector)
    report.mapped = sorted(definition.tool_map)
    report.custom = sorted(c.backend_tool for c in definition.custom_tools)
    report.missing_core = sorted(set(catalog.core_names) - set(definition.tool_map))
    report.unmapped_optional = sorted(
        n for n in catalog.names if n not in definition.tool_map and n not in catalog.core_names
    )

    referenced = {m.backend_tool for m in definition.tool_map.values()}
    referenced |= {c.backend_tool for c in definition.custom_tools}
    report.unknown_backend_tools = sorted(referenced - live)

    return report
