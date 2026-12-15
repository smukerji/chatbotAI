"""VanillaDomainPlugin — single-agent (react) domains.

Implements DomainPlugin using InlineToolRegistry + policy resolve, plus any
connector (MCP) tools the domain declares in DomainDef.tools. No subagent
orchestration — used when DomainDef.agent_mode == 'react'.

agent_mode picks the agent *shape*, not whether the domain can reach an MCP
server: a react domain may talk to a connector exactly like a multi-agent one,
it just puts every tool on one agent instead of splitting them across
delegating subagents.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from deepagents.backends import StateBackend

from src.connectors.dynamic_tools import resolve_mcp_tool_binding
from src.connectors.loader import catalog_connection_registry_name
from src.connectors.registry import connector_registry
from src.domains.config import DomainConfig, GuardrailConfig
from src.plugins.domain_tools import resolve_domain_tools
from src.tools.policy import ToolRuntimeConfig, resolve_inline_tools
from src.tools.registry import BUILTIN_CONNECTOR_NAME

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from deepagents import CompiledSubAgent, SubAgent
    from deepagents.backends import BackendProtocol
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.tools import BaseTool
    from langgraph.store.base import BaseStore

    from src.connectors.registry import ConnectorClient
    from src.domains.schema import DomainDef, SubagentConnectorRef


class VanillaDomainPlugin:
    """Single-agent react-mode plugin driven by InlineToolRegistry + DomainDef."""

    def __init__(
        self,
        definition: DomainDef,
        client: ConnectorClient | None = None,
        *,
        skill_paths: list[str] | None = None,
    ) -> None:
        self.name = definition.name
        self.agent_mode = definition.mode
        self._definition = definition
        self._client = client
        self._skill_paths = skill_paths or []
        self._tools: list[BaseTool] | None = None
        self._extra_prompt: str = ""
        self._built_key: tuple[str, tuple[tuple[str, bool, str], ...], bool] | None = None

    @property
    def system_prompt(self) -> str:
        """Root prompt for create_react_agent — domain system_prompt + extras."""
        base = (self._definition.system_prompt or "").strip() or (
            f"You are the assistant for the '{self.name}' domain. "
            "Use your available tools to answer accurately. "
            "If asked about something off-topic, decline politely."
        )
        if self._extra_prompt:
            return f"{base}\n\n{self._extra_prompt}"
        return base

    async def ensure_ready(
        self,
        *,
        store: BaseStore | None = None,  # noqa: ARG002
        extra_prompt: str = "",
        prompt_overrides: dict[str, str] | None = None,  # noqa: ARG002
        connector_overrides: dict[str, SubagentConnectorRef] | None = None,  # noqa: ARG002
        disabled_tools_by_connection: dict[str, set[str]] | None = None,  # noqa: ARG002
        inline_tool_overlays: dict[str, ToolRuntimeConfig] | None = None,
        common_agent_enabled: bool | None = None,
        enabled_overrides: dict[str, bool] | None = None,  # noqa: ARG002
        interrupt_overrides: dict[str, list[str]] | None = None,  # noqa: ARG002
    ) -> None:
        """Resolve this domain's tools: connector (MCP) tools declared in
        DomainDef.tools, plus inline tools via policy when the common-tools
        capability is enabled (always-on still applies when disabled).

        connector_overrides, disabled_tools_by_connection, and
        enabled_overrides are all accepted-but-unused: they're per-subagent/
        per-DomainCatalogConnection concepts (SubagentDef.connector_ref,
        SubagentEnabledOverride), and react-mode domains have no subagents —
        a single flat DomainDef.tools list instead. Kept in the signature
        purely so AgentRuntime.get_agent can call both plugin types
        identically without branching."""
        use_common = (
            self._definition.common_agent_enabled
            if common_agent_enabled is None
            else bool(common_agent_enabled)
        )
        overlay_key = tuple(
            sorted(
                (name, cfg.enabled, json.dumps(cfg.config, sort_keys=True, default=str))
                for name, cfg in (inline_tool_overlays or {}).items()
            )
        )
        cache_key = (extra_prompt, overlay_key, use_common)
        if self._tools is not None and self._built_key == cache_key:
            return

        self._extra_prompt = extra_prompt

        mcp_tools = list(
            await resolve_domain_tools(
                domain=self.name,
                plugin_name=self._definition.plugin,
                client=self._client,
                requested=list(self._definition.tools),
            )
        )
        bound_names: set[str] = {tool.name for tool in mcp_tools}
        for binding in self._definition.mcp_tool_bindings:
            if not binding.enabled:
                continue
            if binding.exposed_name in bound_names:
                raise ValueError(f"duplicate React MCP tool binding {binding.exposed_name!r}")
            registry_name = catalog_connection_registry_name(
                self.name,
                binding.catalog_entry_id,
                binding.connection_id,
            )
            connection = connector_registry.live(registry_name)
            mcp_tools.append(
                await resolve_mcp_tool_binding(
                    connection,
                    source_tool=binding.source_tool,
                    exposed_name=binding.exposed_name,
                    business_id=connection.business_id,
                )
            )
            bound_names.add(binding.exposed_name)

        inline = resolve_inline_tools(
            self.name,
            inline_tools=list(self._definition.inline_tools) if use_common else [],
            overlays=inline_tool_overlays if use_common else None,
        )
        self._tools = [*mcp_tools, *inline]
        self._built_key = cache_key

    def subagents(self) -> Sequence[SubAgent | CompiledSubAgent]:
        return []

    def tools(self) -> Sequence[BaseTool | Callable[..., object]]:
        if self._tools is None:
            # ensure_ready() hasn't run, so MCP tools aren't resolvable here
            # (that needs an await). Inline tools are the honest subset rather
            # than nothing; the full set appears once ensure_ready has run.
            return resolve_inline_tools(
                self.name,
                inline_tools=list(self._definition.inline_tools),
            )
        return self._tools

    def middleware(self) -> Sequence[AgentMiddleware]:
        return []

    def backend(self) -> BackendProtocol:
        return StateBackend()

    def connectors(self) -> Sequence[str]:
        """The connector this domain depends on, if any. Must report it
        honestly: connectors.py's delete route refuses to remove a connector
        still referenced by a live domain, and it learns that from here — a
        react domain reporting [] would let its own MCP server be deleted out
        from under it."""
        name = self._definition.connector
        if not name or name == BUILTIN_CONNECTOR_NAME:
            return []
        return [name]

    def config(self) -> DomainConfig:
        g = self._definition.guardrails
        return DomainConfig(
            skills=list(self._skill_paths),
            guardrails=GuardrailConfig(
                tool_call_run_limit=g.tool_call_run_limit,
                tool_call_thread_limit=g.tool_call_thread_limit,
                model_call_run_limit=g.model_call_run_limit,
                model_call_thread_limit=g.model_call_thread_limit,
                pii_types=list(g.pii_types),
                per_tool_call_limit=g.per_tool_call_limit,
                tool_retry_max=g.tool_retry_max,
                summarize_react_history=g.summarize_react_history,
            ),
            behavioral_memory=self._definition.behavioral_memory,
        )
