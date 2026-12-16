"""Inline tool registry — Python-native StructuredTools that don't require an
external MCP server. Two scopes:

  - Global: available to every domain regardless of connector config.
  - Domain-scoped: available only to one specific domain by name.

The registry is populated at startup (see src/main.py) by registering the
builtin tool set (src/tools/builtins.py). ConfigDomainPlugin / VanillaDomainPlugin
resolve tools via src/tools/policy.py (allowlist + always-on + overlays).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from langchain_core.tools import BaseTool

# Reserved connector name: domains using this skip MCP and rely solely on
# inline/builtin tools. Exposed here so all callers use one constant instead
# of the magic string "builtin" scattered across the codebase.
BUILTIN_CONNECTOR_NAME = "builtin"


class InlineToolRegistry:
    """Singleton registry of Python-native tools, keyed by domain and tool name."""

    def __init__(self) -> None:
        self._global: dict[str, BaseTool] = {}
        self._by_domain: dict[str, dict[str, BaseTool]] = {}

    def register_global(self, tool: BaseTool) -> None:
        """Register a tool available to ALL domains (lookup by name). Opt-in
        visibility is enforced by src.tools.policy.effective_tool_names — not
        by omitting registration."""
        self._global[tool.name] = tool

    def register_domain(self, domain: str, tool: BaseTool) -> None:
        """Register a tool available only to `domain`. Domain-scoped tools
        shadow global tools with the same name for that domain."""
        self._by_domain.setdefault(domain, {})[tool.name] = tool

    def get_tools(
        self,
        domain: str,
        *,
        names: list[str] | None = None,
    ) -> list[BaseTool]:
        """Return tools visible to `domain` filtered by exact `names`.

        Callers that need always-on + allowlist semantics must pass the
        already-merged name list from `src.tools.policy.effective_tool_names`.
        Passing `names=None` or `names=[]` returns an empty list (never the
        full catalog) — use policy.resolve_inline_tools for domain resolution.
        """
        merged: dict[str, BaseTool] = {**self._global}
        merged.update(self._by_domain.get(domain, {}))
        if not names:
            return []
        name_set = set(names)
        return [t for t in merged.values() if t.name in name_set]

    def available_names(self) -> list[str]:
        """All globally registered tool names — used by the admin API to
        enumerate available builtins a domain can opt in to."""
        return sorted(self._global)

    def available_domain_names(self, domain: str) -> list[str]:
        """Global names plus domain-specific tool names for `domain`."""
        names = set(self._global) | set(self._by_domain.get(domain, {}))
        return sorted(names)


inline_tool_registry = InlineToolRegistry()
