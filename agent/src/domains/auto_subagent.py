"""Auto-generate a subagent for a newly connected MCP catalog connection.

Connecting a catalog entry (src/api/routes/domain_catalog_connections.py)
only ever proved credentials work and registered a live client — it never
gave the orchestrator anything to route to. deepagents' root agent delegates
to a subagent purely by matching the user's request against that subagent's
`description` (deepagents' TASK_SYSTEM_PROMPT), so a connection with no
subagent referencing it is invisible to every chat turn: the orchestrator
falls back to whichever subagent's description reads closest (usually
common-tools-agent, which then does a web search instead of calling the
connector's real tools).

This module builds a deterministic SubagentDef from a verified connection's
catalog metadata and live tools. It never calls an LLM during connection or
prefill, keeping connector setup predictable and free of model cost.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from src.domains.schema import SubagentConnectorRef, SubagentDef

if TYPE_CHECKING:
    from src.models.connector_catalog import ConnectorCatalogEntry
    from src.models.domain_catalog_connection import DomainCatalogConnection

_SYSTEM_PROMPT_TEMPLATE = """\
You are the {display_name} specialist agent for this domain.

Handle requests using only your connected {display_name} tools. Stay within \
{display_name}-related work; if a request isn't served by your tools, say so \
plainly so the orchestrator can route it elsewhere. Return concise, factual \
results the orchestrator can relay to the user.\
"""
"""Role framing only — see the matching note in subagent_grouping.py. Tool-use
rules live in src/domains/tool_discipline.py and are composed in at build time."""

_DESTRUCTIVE_NAME_PREFIXES = (
    "delete_",
    "remove_",
    "merge_",
    "push_",
    "force_",
    "publish_",
    "send_",
    "create_",
    "update_",
    "write_",
    "set_",
)
"""Cheap deterministic backstop for when the LLM call itself failed (no
classification available at all) — a name-prefix heuristic is blunt but
erring toward MORE approval prompts on a failure path is the safer default,
consistent with the prompt's own "when unsure, flag it" guidance."""


def _heuristic_destructive_tools(tool_names: list[str]) -> list[str]:
    return [t for t in tool_names if t.lower().startswith(_DESTRUCTIVE_NAME_PREFIXES)]


_NAME_RE = re.compile(r"[^a-z0-9]+")


def _slugify(raw: str, *, fallback: str) -> str:
    slug = _NAME_RE.sub("-", raw.strip().lower()).strip("-")
    return slug or fallback


def _dedupe_name(name: str, existing_names: set[str]) -> str:
    if name not in existing_names:
        return name
    suffix = 2
    while f"{name}-{suffix}" in existing_names:
        suffix += 1
    return f"{name}-{suffix}"


def _fallback_def(
    entry: ConnectorCatalogEntry,
    tool_names: list[str],
) -> tuple[str, str]:
    name = _slugify(f"{entry.id}-agent", fallback="connector-agent")
    shown = ", ".join(tool_names[:8])
    more = f" (+{len(tool_names) - 8} more)" if len(tool_names) > 8 else ""
    description = (
        f"Specialist for {entry.display_name} tools: {shown}{more}. "
        f"Delegate here for any request about {entry.display_name}."
    )
    return name, description


async def generate_subagent_for_connection(
    entry: ConnectorCatalogEntry,
    row: DomainCatalogConnection,
    tool_names: list[str],
    existing_names: list[str],
) -> SubagentDef:
    """Build a deterministic, zero-LLM-cost connection-scoped SubagentDef."""
    name, description = _fallback_def(entry, tool_names)
    destructive_tools = _heuristic_destructive_tools(tool_names)

    slug = _slugify(name, fallback=_fallback_def(entry, tool_names)[0])
    final_name = _dedupe_name(slug, set(existing_names))

    return SubagentDef(
        name=final_name,
        description=description,
        system_prompt=_SYSTEM_PROMPT_TEMPLATE.format(display_name=entry.display_name),
        tools=[],  # empty + connector_ref set => ensure_ready() resolves ALL
        # of this connection's tools (generic_plugin.py:286-298).
        interrupt_on=destructive_tools,
        connector_ref=SubagentConnectorRef(
            catalog_entry_id=entry.id,
            connection_id=row.id,
        ),
    )
