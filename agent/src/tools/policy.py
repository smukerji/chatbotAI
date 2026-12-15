"""Tool enablement policy for the harness.

Centralizes always-on vs opt-in semantics and per-domain config application so
ConfigDomainPlugin, VanillaDomainPlugin, and the admin API share one rule:

  1. ALWAYS_ON tools are always available (zero-risk builtins).
  2. DomainDef.inline_tools is an allowlist of additional builtins.
  3. Empty inline_tools means always-on only — never "all tools".
  4. DomainInlineToolConfig can disable an opt-in tool or supply tool kwargs
     (e.g. call_http allowed_hosts) without changing DomainDef.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from langchain_core.tools import BaseTool

# Safe defaults — must stay zero-dependency / non-egress.
ALWAYS_ON_TOOL_NAMES: tuple[str, ...] = (
    "get_current_datetime",
    # Customer memory: read/write the engine's own DB for the customer in this chat.
    "get_customer_history",
    "remember_customer_fact",
)


@dataclass(frozen=True)
class ToolRuntimeConfig:
    """Resolved per-tool overlay from DomainInlineToolConfig (or defaults)."""

    enabled: bool = True
    config: dict[str, Any] = field(default_factory=dict)


def effective_tool_names(
    inline_tools: list[str] | None,
    *,
    always_on: tuple[str, ...] = ALWAYS_ON_TOOL_NAMES,
    overlays: dict[str, ToolRuntimeConfig] | None = None,
) -> list[str]:
    """Merge always-on + allowlist, then apply enable/disable overlays.

    Empty or None `inline_tools` → always-on only (never the full catalog).
    Always-on names cannot be disabled via overlay.
    """
    requested = list(dict.fromkeys([*always_on, *(inline_tools or [])]))
    if not overlays:
        return requested

    out: list[str] = []
    for name in requested:
        overlay = overlays.get(name)
        if name in always_on:
            out.append(name)
            continue
        if overlay is not None and not overlay.enabled:
            continue
        out.append(name)
    return out


def resolve_inline_tools(
    domain: str,
    *,
    inline_tools: list[str] | None,
    overlays: dict[str, ToolRuntimeConfig] | None = None,
) -> list[BaseTool]:
    """Build the live StructuredTool list for a domain from policy + registry."""
    from src.tools.builtins import build_call_http_tool
    from src.tools.registry import inline_tool_registry

    names = effective_tool_names(inline_tools, overlays=overlays)
    tools: list[BaseTool] = []
    for name in names:
        if name == "call_http":
            cfg = (overlays or {}).get(name)
            allowed_hosts = None
            if cfg and isinstance(cfg.config.get("allowed_hosts"), list):
                allowed_hosts = [str(h) for h in cfg.config["allowed_hosts"]]
            tools.append(build_call_http_tool(allowed_hosts=allowed_hosts))
            continue
        tools.extend(inline_tool_registry.get_tools(domain, names=[name]))
    return tools
