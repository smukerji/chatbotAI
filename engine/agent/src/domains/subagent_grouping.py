"""Propose a multi-subagent grouping from a connector's live tool list,
before any DomainCatalogConnection row (or even a domain) necessarily
exists — the wizard-time counterpart to auto_subagent.py's
generate_subagent_for_connection, which requires a persisted connection row.

A connector with a handful of tools becomes one subagent; a connector with
many becomes a few focused specialists (e.g. GitHub's ~40 tools split into
"issues & PRs" / "repo & files" / "releases & teams") — the LLM judges the
split, this module only validates and shapes the result. Proposal only:
nothing here writes to the database. The caller (an API route) decides what,
if anything, to persist.
"""

from __future__ import annotations

import json
from typing import Any

import structlog

from src.core.llm import get_chat_model
from src.domains.auto_subagent import _dedupe_name, _slugify

log = structlog.get_logger(__name__)

_GROUPING_PROMPT = """\
You are splitting one connector's tools into specialist subagents inside a \
multi-agent orchestrator. The orchestrator picks WHICH subagent handles a \
user's message by matching the message against each subagent's one-\
paragraph description — not by looking at tool names. Each description IS \
a routing signal, so it must state concretely what kinds of user requests \
belong there.

Connector: {display_name} (category: {category})
{connector_description}

Tools this connection exposes ({tool_count} total):
{tool_list}

Group these tools into specialist subagents:
- A small, focused tool set (roughly under 12 tools) usually needs only ONE group.
- A large tool set should split into a FEW natural specialists by what a \
user would ask for (e.g. "issues & pull requests" vs "repository & files" \
vs "releases & team management") — not one subagent per tool, and not \
necessarily one subagent for everything either.
- Every tool name in your output MUST be copied exactly from the list above.
- Every tool should appear in exactly one group. If a tool genuinely fits \
nowhere else, put it in a catch-all group rather than omitting it.

Also flag which of a group's own tools are DESTRUCTIVE or hard to undo — \
anything that deletes, merges, pushes/commits, force-updates, publishes, \
sends, or otherwise changes state outside this system in a way that isn't \
trivially reversible. Read-only tools (get/list/search/read) are never \
destructive. When genuinely unsure, prefer flagging it: a human approval \
prompt on a safe tool costs a click; skipping it on an unsafe one doesn't.

Return ONLY a JSON array, no prose, no markdown fences:
[{{"name": "short-kebab-case-name-ending-in-agent", \
"description": "1-3 sentences: what this subagent does and concrete \
examples of user requests it should be delegated for", \
"tools": ["tool_one", "tool_two"], \
"destructive_tools": ["tool_two"]}}]
"""

_SYSTEM_PROMPT_TEMPLATE = """\
You are the {display_name} specialist agent for this domain.

Handle requests using only your connected {display_name} tools. Stay within \
{display_name}-related work; if a request isn't served by your tools, say so \
plainly so the orchestrator can route it elsewhere. Return concise, factual \
results the orchestrator can relay to the user.\
"""
"""Role framing only. The tool-use rules that used to be inlined here now come
from src/domains/tool_discipline.py, composed into every subagent's prompt via
_directives_for_profile — one definition instead of a copy in this file and
another in auto_subagent.py, and it reaches hand-authored subagents too."""


class SuggestedSubagentGroup:
    """Plain internal carrier — the API route maps this onto its own
    Pydantic response schema. Kept schema-agnostic here so this module has
    no FastAPI/pydantic-schemas dependency."""

    def __init__(
        self,
        name: str,
        description: str,
        system_prompt: str,
        tools: list[str],
        destructive_tools: list[str] | None = None,
    ) -> None:
        self.name = name
        self.description = description
        self.system_prompt = system_prompt
        self.tools = tools
        self.destructive_tools = destructive_tools or []
        """Subset of `tools` the model flagged as destructive/hard-to-undo —
        the caller defaults these into interrupt_on so a generated subagent
        doesn't ship with human-in-the-loop silently off for risky actions."""


def _parse_groups(raw: str) -> list[dict[str, Any]]:
    """Pull the JSON array out of the reply, tolerating ```json fences and
    surrounding prose (same tolerance as plugin_admin.py's
    _parse_suggestions and auto_subagent.py's _parse_generation)."""
    text = raw.strip()
    if "```" in text:
        text = text.split("```")[1].removeprefix("json").strip()
    start, end = text.find("["), text.rfind("]")
    if start == -1 or end == -1:
        raise ValueError(f"no JSON array in model reply: {raw[:200]}")
    parsed = json.loads(text[start : end + 1])
    return [p for p in parsed if isinstance(p, dict)]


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
classification available at all) — a name-prefix heuristic is blunt
(over-flags things like create_or_update_file's read-adjacent siblings) but
erring toward MORE approval prompts on a failure path is the safer default,
consistent with the prompt's own "when unsure, flag it" guidance."""


def _heuristic_destructive_tools(tool_names: list[str]) -> list[str]:
    return [t for t in tool_names if t.lower().startswith(_DESTRUCTIVE_NAME_PREFIXES)]


def _fallback_single_group(
    display_name: str,
    tool_names: list[str],
    existing_names: list[str],
) -> list[SuggestedSubagentGroup]:
    name = _dedupe_name(
        _slugify(f"{display_name}-agent", fallback="connector-agent"), set(existing_names)
    )
    shown = ", ".join(tool_names[:8])
    more = f" (+{len(tool_names) - 8} more)" if len(tool_names) > 8 else ""
    description = (
        f"Specialist for {display_name} tools: {shown}{more}. "
        f"Delegate here for any request about {display_name}."
    )
    return [
        SuggestedSubagentGroup(
            name=name,
            description=description,
            system_prompt=_SYSTEM_PROMPT_TEMPLATE.format(display_name=display_name),
            tools=list(tool_names),
            destructive_tools=_heuristic_destructive_tools(tool_names),
        )
    ]


async def propose_subagent_groups(
    *,
    display_name: str,
    category: str,
    connector_description: str,
    tool_names: list[str],
    existing_names: list[str],
) -> tuple[list[SuggestedSubagentGroup], list[str]]:
    """Returns (groups, uncovered_tools). Never raises — an LLM/parse
    failure degrades to one group covering every tool, same posture as
    auto_subagent.generate_subagent_for_connection's fallback.

    Every tool name in every returned group is guaranteed to be a real name
    from `tool_names` — a name the model invents is dropped, not passed
    through, since an unresolvable tool name would otherwise fail loudly at
    chat time (resolve_domain_tools' ValueError) instead of here, at
    proposal time, where a human can still see and fix it.
    """
    if not tool_names:
        return [], []

    try:
        prompt = _GROUPING_PROMPT.format(
            display_name=display_name,
            category=category,
            connector_description=connector_description or "(no catalog description)",
            tool_count=len(tool_names),
            tool_list="\n".join(f"- {t}" for t in tool_names),
        )
        # temperature=0: a grouping/naming task with a right-ish answer, not
        # creative generation — matches auto_subagent.py / plugin_admin.py.
        reply = await get_chat_model(temperature=0).ainvoke(prompt)
        raw_groups = _parse_groups(str(reply.content))
        if not raw_groups:
            raise ValueError("model returned no groups")
    except Exception:
        log.warning(
            "subagent_grouping_failed",
            display_name=display_name,
            tool_count=len(tool_names),
            exc_info=True,
        )
        return _fallback_single_group(display_name, tool_names, existing_names), []

    valid_tools = set(tool_names)
    claimed: set[str] = set()
    used_names: set[str] = set(existing_names)
    groups: list[SuggestedSubagentGroup] = []

    for raw in raw_groups:
        raw_name = str(raw.get("name") or "").strip()
        raw_description = str(raw.get("description") or "").strip()
        raw_tools = raw.get("tools")
        if not raw_name or not raw_description or not isinstance(raw_tools, list):
            continue

        # Drop hallucinated names and tools already claimed by an earlier
        # group in this same response — same posture as plugin_admin.py's
        # auto_map validation loop (valid/claimed), applied per-tool instead
        # of per-mapping.
        group_tools = [
            t for t in raw_tools if isinstance(t, str) and t in valid_tools and t not in claimed
        ]
        if not group_tools:
            continue
        claimed.update(group_tools)

        # destructive_tools must be a subset of THIS group's own (validated)
        # tools — a name outside group_tools is either hallucinated or
        # belongs to a different group and is meaningless here either way.
        raw_destructive = raw.get("destructive_tools")
        group_tools_set = set(group_tools)
        destructive_tools = (
            [t for t in raw_destructive if isinstance(t, str) and t in group_tools_set]
            if isinstance(raw_destructive, list)
            else []
        )

        name = _dedupe_name(_slugify(raw_name, fallback="connector-agent"), used_names)
        used_names.add(name)
        groups.append(
            SuggestedSubagentGroup(
                name=name,
                description=raw_description,
                system_prompt=_SYSTEM_PROMPT_TEMPLATE.format(display_name=display_name),
                tools=group_tools,
                destructive_tools=destructive_tools,
            )
        )

    if not groups:
        return _fallback_single_group(display_name, tool_names, existing_names), []

    uncovered = [t for t in tool_names if t not in claimed]
    return groups, uncovered
