"""Wrapper plugin definition — the adapter between one backend and the
standard tool contract.

A wrapper is data, not a Python class: it names a connector, maps standard tool
names onto whatever that backend actually calls them, and may add custom tools
for capabilities no standard tool covers. Assign a wrapper to a domain and the
domain runs on standard names, so its prompts and subagents are the same ones
every other domain uses.
"""

from __future__ import annotations

from pydantic import BaseModel, Field, model_validator

from src.plugins.standard import get_standard_catalog


class ToolMapping(BaseModel):
    """How one standard tool is served by this backend."""

    backend_tool: str
    """The tool name as the connector's own tools/list reports it."""
    description_override: str = ""
    """Replaces the backend's description when it leaks backend vocabulary or
    warns about backend quirks the wrapper now handles. Empty = keep the
    backend's own text."""


class CustomTool(BaseModel):
    """A capability this domain has that no standard tool covers.

    First-class, not an escape hatch: a domain legitimately has tools nobody
    else does (clinic's treatment catalog, a forum's post feed). Custom tools
    are exposed under their backend name — there is no standard name to map
    them to.
    """

    backend_tool: str
    description_override: str = ""


class WrapperPluginDef(BaseModel):
    name: str
    connector: str
    """Connector-registry name reaching this backend."""
    tool_map: dict[str, ToolMapping] = Field(default_factory=dict)
    """standard tool name -> how this backend serves it."""
    custom_tools: list[CustomTool] = Field(default_factory=list)
    gated_tools: list[str] = Field(default_factory=list)
    """Tools requiring human confirmation, named by the name the AGENT sees
    (standard name, or a custom tool's backend name). Additive to the
    catalog's own `gated` defaults — a wrapper may gate more, never less."""

    @model_validator(mode="after")
    def _validate_against_catalog(self) -> WrapperPluginDef:
        catalog = get_standard_catalog()

        unknown = sorted(set(self.tool_map) - set(catalog.names))
        if unknown:
            raise ValueError(
                f"tool_map references unknown standard tool(s): {unknown}. Known: {catalog.names}"
            )

        # Core coverage is what "conformant" means. Checked here rather than
        # only at registration so a YAML wrapper fails at load time too.
        missing_core = sorted(set(catalog.core_names) - set(self.tool_map))
        if missing_core:
            raise ValueError(
                f"wrapper {self.name!r} does not map required core tool(s): {missing_core}"
            )

        exposed = self.exposed_tool_names
        stray = sorted(set(self.gated_tools) - set(exposed))
        if stray:
            raise ValueError(f"gated_tools names tool(s) this wrapper does not expose: {stray}")
        return self

    @property
    def exposed_tool_names(self) -> list[str]:
        """Every name the agent will see — standard names it maps, plus custom
        tools under their backend name."""
        return [*self.tool_map, *(c.backend_tool for c in self.custom_tools)]

    @property
    def effective_gated_tools(self) -> list[str]:
        """Catalog defaults plus this wrapper's additions.

        Union rather than override: `create_appointment` is gated in the
        catalog because a booking is a real-world commitment, and a wrapper
        must not be able to quietly un-gate a write by omitting it.
        """
        catalog = get_standard_catalog()
        defaults = {n for n in catalog.gated_names if n in self.tool_map}
        return sorted(defaults | set(self.gated_tools))
