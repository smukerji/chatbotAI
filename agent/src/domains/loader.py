"""Load domain definitions from config/domains/*.yaml into the DomainRegistry.

This is the config-driven replacement for hand-registering plugin instances
(main.py used to do `domain_registry.register(ClinicDomainPlugin())`
directly) — a domain's entire shape (subagents, tool groupings, guardrails,
skills, which connector it talks to) now lives in one YAML file per domain.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

import structlog
import yaml

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

from src.connectors.registry import ConnectorRegistry, UnknownConnectorError, connector_registry
from src.domains.generic_plugin import ConfigDomainPlugin
from src.domains.registry import DomainRegistry, domain_registry
from src.domains.schema import (
    DomainDef,
    GuardrailDef,
    McpToolBinding,
    SubagentDef,
    resolve_skill_paths,
)
from src.domains.vanilla_plugin import VanillaDomainPlugin
from src.models.domain import Domain
from src.plugins.registry import UnknownPluginError, plugin_registry
from src.tools.registry import BUILTIN_CONNECTOR_NAME

log = structlog.get_logger(__name__)


def parse_domain_file(text: str) -> DomainDef:
    raw = yaml.safe_load(text) or {}
    return DomainDef.model_validate(raw)


def _build_plugin(
    definition: DomainDef,
    *,
    connectors: ConnectorRegistry,
    skill_paths: list[str],
) -> ConfigDomainPlugin | VanillaDomainPlugin:
    """Pick react vs multi-agent plugin from DomainDef.agent_mode.

    Both modes resolve the domain's connector: agent_mode chooses the agent
    *shape* (one react agent vs. delegating subagents), not whether the domain
    can reach an MCP server. Wiring the client only into the multi-agent branch
    made "react" silently mean "inline tools only" — a react domain declaring a
    connector built cleanly and then told users it had no access to their data.
    """
    # A wrapper plugin already names its connector, so it wins over the
    # domain's own `connector:` — two sources for one client would be
    # ambiguous, and the wrapper's mapping is only valid against the backend
    # it was written for.
    connector_name = definition.connector
    if definition.plugin:
        try:
            connector_name = plugin_registry.resolve(definition.plugin).connector
        except UnknownPluginError:
            log.warning(
                "domain_plugin_missing",
                domain=definition.name,
                plugin=definition.plugin,
                fallback_connector=connector_name,
            )


    client = None
    if connector_name and connector_name != BUILTIN_CONNECTOR_NAME:
        try:
            # Tool closures can remain alive in an agent cache across many
            # sessions. Resolve through a live registry proxy so replacing a
            # connection after auth/PAT renewal takes effect on the next call.
            client = connectors.live(connector_name)
        except UnknownConnectorError:
            # A deleted, disabled, or expired catalog connection must not take
            # down the entire service during startup. The domain remains
            # available with its inline tools; its MCP operations fail closed
            # until an authorized admin reconnects the saved connection.
            log.warning(
                "domain_connector_unavailable",
                domain=definition.name,
                connector=connector_name,
            )

    if definition.mode == "react":
        return VanillaDomainPlugin(definition, client, skill_paths=skill_paths)
    return ConfigDomainPlugin(definition, client, skill_paths=skill_paths)


def load_domain(
    path: str | Path,
    *,
    connectors: ConnectorRegistry | None = None,
    domains: DomainRegistry | None = None,
) -> ConfigDomainPlugin | VanillaDomainPlugin:
    """Parse one domain YAML file and register the matching plugin type.
    Connector is optional: None or 'builtin' skips MCP and uses inline tools."""
    connector_source = connectors if connectors is not None else connector_registry
    domain_target = domains if domains is not None else domain_registry

    file_path = Path(path)
    definition = parse_domain_file(file_path.read_text())
    skill_paths = resolve_skill_paths(definition, base_dir=file_path.resolve().parent)

    plugin = _build_plugin(definition, connectors=connector_source, skill_paths=skill_paths)
    domain_target.register(plugin)
    return plugin


def load_domains_dir(
    directory: str | Path,
    *,
    connectors: ConnectorRegistry | None = None,
    domains: DomainRegistry | None = None,
) -> list[ConfigDomainPlugin | VanillaDomainPlugin]:
    """Load every *.yaml file directly under `directory` as a domain
    definition. Order is filename-sorted for deterministic registration."""
    dir_path = Path(directory)
    plugins: list[ConfigDomainPlugin | VanillaDomainPlugin] = []
    for yaml_path in sorted(dir_path.glob("*.yaml")):
        plugins.append(load_domain(yaml_path, connectors=connectors, domains=domains))
    return plugins


def domain_def_from_row(row: Domain) -> DomainDef:
    """Build the same DomainDef shape a YAML file would parse into, from a
    DB row — the two are interchangeable inputs to the plugin builders."""
    return DomainDef(
        name=row.name,
        business_id=getattr(row, "business_id", None),
        connector=row.connector,
        mode=getattr(row, "mode", "multi_agent"),
        prompt_profile=getattr(row, "prompt_profile", "generic") or "generic",
        system_prompt=getattr(row, "system_prompt", "") or "",
        subagents=[SubagentDef.model_validate(s) for s in (row.subagents or [])],
        skills=[],
        guardrails=GuardrailDef.model_validate(row.guardrails or {}),
        behavioral_memory=row.behavioral_memory,
        inline_tools=list(getattr(row, "inline_tools", []) or []),
        common_agent_enabled=bool(getattr(row, "common_agent_enabled", True)),
        tools=list(getattr(row, "tools", []) or []),
        mcp_tool_bindings=[
            McpToolBinding.model_validate(binding)
            for binding in (getattr(row, "mcp_tool_bindings", []) or [])
        ],
        plugin=getattr(row, "plugin", None),
    )


def register_db_domain(
    row: Domain,
    *,
    connectors: ConnectorRegistry | None = None,
    domains: DomainRegistry | None = None,
) -> ConfigDomainPlugin | VanillaDomainPlugin:
    """Register one DB-stored domain into the registry — called both at
    startup and immediately after a new/updated domain is created via the
    API. replace=True: a DB row is always allowed to re-register its own
    name (initial load or a legitimate update) — DomainRegistry.register's
    collision rejection targets a *different* source (YAML) accidentally
    reusing the same name, which create_domain's own pre-check (409 on
    collision with domain_registry.names()) already guards at creation
    time; this covers updates to an existing row."""
    connector_source = connectors if connectors is not None else connector_registry
    domain_target = domains if domains is not None else domain_registry

    from src.connectors.torri_app import connector_name, register_torri_app_connector

    if row.external_bot_id and row.connector == connector_name(row.name):
        # A concierge acting on a Torri bot's data: (re)register its scoped
        # connector before the plugin resolves it.
        register_torri_app_connector(row.name, row.external_bot_id)
        from src.domains.concierge import remember_timezone

        remember_timezone(row.name, row.business_answers if isinstance(row.business_answers, dict) else None)
    definition = domain_def_from_row(row)
    plugin = _build_plugin(definition, connectors=connector_source, skill_paths=[])
    domain_target.register(plugin, replace=True)
    return plugin


async def load_db_domains(
    session: AsyncSession,
    *,
    connectors: ConnectorRegistry | None = None,
    domains: DomainRegistry | None = None,
) -> list[ConfigDomainPlugin | VanillaDomainPlugin]:
    """Load every DB-stored domain at startup alongside YAML domains."""
    from sqlalchemy import select

    result = await session.execute(select(Domain))
    return [
        register_db_domain(row, connectors=connectors, domains=domains)
        for row in result.scalars().all()
    ]
