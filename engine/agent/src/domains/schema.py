"""Data shape for a domain definition read from config (YAML/DB) — the
config-driven counterpart to hand-written plugins like ClinicDomainPlugin.

A DomainDef fully describes a domain: which connector(s) it talks to, its
subagent split (name/description/system_prompt/tool names/HITL gate), its
skill files, and its guardrails. src/domains/generic_plugin.py turns a
DomainDef into a live DomainPlugin — resolving each subagent's tool *names*
against the connector's real, live tool catalog at ensure_ready() time via the
same dynamic-tool-resolution path ClinicDomainPlugin already used
(src/connectors/dynamic_tools.py), so nothing here hand-authors a tool schema.

Adding a new domain (or a new tenant of an existing one) is: write a new
config/domains/<name>.yaml, no new Python class.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

if TYPE_CHECKING:
    from pathlib import Path


class SubagentConnectorRef(BaseModel):
    """Points a subagent at one specific DomainCatalogConnection instead of
    the domain's default connector — a reference, not a copy of credentials
    (n8n's credential-reference pattern: a node holds {type, id}, never the
    secret itself)."""

    catalog_entry_id: str
    connection_id: str
    """Always a concrete DomainCatalogConnection id, resolved at save time
    (the Studio subagent editor picks a specific connection, never a bare
    catalog_entry_id) — never resolved lazily at ensure_ready() time. This
    keeps ensure_ready() DB-free (pure ConnectorRegistry lookup by the fully-
    qualified key register_catalog_connection already produces) and avoids a
    stale binding: if it were re-resolved by "the domain's sole connection of
    this type" on every read, adding a second connection later would make a
    previously-unambiguous reference start pointing at whichever connection
    happens to match first — silently changing which credentials/tools a
    subagent runs against without anyone editing that subagent."""


class McpToolBinding(BaseModel):
    """A contract-approved MCP tool exposed by a multi-connector React domain."""

    catalog_entry_id: str
    connection_id: str
    source_tool: str
    exposed_name: str
    enabled: bool = True
    interrupt_on: bool = False

    @model_validator(mode="after")
    def _require_namespace(self) -> McpToolBinding:
        if "__" not in self.exposed_name:
            raise ValueError("exposed_name must be namespaced, e.g. github__create_pull_request")
        return self


class SubagentDef(BaseModel):
    name: str
    description: str
    system_prompt: str
    tools: list[str] = Field(default_factory=list)
    interrupt_on: list[str] = Field(default_factory=list)
    """Tool names on this subagent that require human-in-the-loop confirmation
    before executing (deepagents SubAgent.interrupt_on wants {name: True})."""
    procedural_memory: bool = False
    """When true, this subagent gets get_procedure/propose_procedure_update
    tools (src/memory/procedure_tools.py) added on top of its connector
    tools, and propose_procedure_update is automatically added to
    interrupt_on — a bad procedural write would affect every future
    session/user in this domain, so it is never ungated regardless of what
    this subagent's own interrupt_on list says."""
    model_provider: str | None = None
    """Optional subagent-level LLM provider override (e.g. 'openai', 'anthropic').
    If None, inherits the domain-level or harness default provider."""
    model_name: str | None = None
    """Optional subagent-level LLM model name override (e.g. 'gpt-4o-mini', 'claude-3-5-haiku').
    If None, inherits the domain-level or harness default model."""
    temperature: float | None = None
    """Optional subagent-level temperature override. If None, inherits domain-level."""
    connector_ref: SubagentConnectorRef | None = None
    """None (default) = resolve this subagent's tools against the domain's
    single Domain.connector, today's behavior, unchanged. Set = resolve
    against this specific catalog connection's client instead (see
    generic_plugin.py's ensure_ready loop)."""
    tool_call_limits: dict[str, int] = Field(default_factory=dict)
    """Per-subagent, per-tool ToolCallLimitMiddleware run-limit overrides —
    layered on top of (not replacing) the domain-wide
    GuardrailConfig.per_tool_call_limit. Lets one subagent cap one specific
    tool it holds tighter (or looser) than every other tool it holds,
    without raising the domain-wide, all-tools value every other subagent
    would also inherit. Introduced for a wiki-navigating subagent's hop
    count (issue #42), but generic to any subagent needing this."""
    attach_tool_results: list[str] = Field(default_factory=list)
    """Names of this subagent's own tools whose results code appends, verbatim, to
    the subagent's final message (AttachToolResultsMiddleware). Lets the subagent's
    prompt ask for a short note instead of retyping a table its tool already
    returned: DKL's availability specialist and its `id=HH:MM` slot list. Data, not
    code, so a clinic gets it by resync together with the prompt that depends on it."""
    attach_selector: str | None = None
    """Name of a selector in src/domains/attach_selectors.py that chooses WHICH of
    `attach_tool_results`' results, or which parts of them, are attached, instead of
    attaching every one in full. Needs `attach_tool_results`; ignored without it.
    DKL's availability specialist names `dkl_availability_offers`, so the
    Orchestrator reads up to three openings per date, not a week of slots."""
    end_on_tool_success: list[str] = Field(default_factory=list)
    """Names of this subagent's own tools after whose result code may end the subagent's
    run with its own final text instead of a model call (EndOnToolSuccessMiddleware).
    DKL's Booking Specialist names `create_booking`: the report it would write restates the
    result. Needs `end_finisher`; ignored without it. An older API that reads a row holding
    this field ignores it, and the subagent keeps writing its own report."""
    end_finisher: str | None = None
    """Name of a finisher in src/domains/end_finishers.py: the function that decides, from
    the run's messages, whether the run is done and what its final text is. It returns nothing
    whenever it is not sure, and the model then writes its own report."""
    attach_note_token_limit: int | None = Field(default=None, ge=1)
    """Output-token limit on the model call that writes this subagent's note once
    `attach_tool_results` is on (AttachToolResultsMiddleware). None = the middleware's own
    default, 300, sized for the availability specialist's three-sentence note. DKL's
    clinic-info specialist sets more: its note also carries the caller's identity, the
    clinic's details and its staff."""


class GuardrailDef(BaseModel):
    tool_call_run_limit: int | None = None
    tool_call_thread_limit: int | None = None
    model_call_run_limit: int | None = None
    model_call_thread_limit: int | None = None
    pii_types: list[str] = Field(default_factory=list)
    per_tool_call_limit: int | None = None
    """Deterministic per-tool cap (independent of tool_call_run_limit's
    aggregate-across-all-tools cap) — stops one tool being called
    near-duplicate times in a single subagent run regardless of prompt
    wording. See GuardrailConfig.per_tool_call_limit."""
    tool_retry_max: int | None = 2
    """Retries before a failing tool's error is returned to the model as a
    ToolMessage rather than ending the turn. Defaults ON — see
    GuardrailConfig.tool_retry_max."""
    summarize_react_history: bool = True
    """Whether react-mode domains summarize history as it grows. Defaults ON;
    no effect on multi_agent domains, which get summarization from
    create_deep_agent's base stack — see
    GuardrailConfig.summarize_react_history."""


class DomainDef(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    name: str
    business_id: str | None = None
    """The clinic this agent speaks for, when it is a clinic agent (see
    models/domain.py). None for every domain that has no tenant. When set,
    chat turns use the governed tenant-neutral coordinator contract; live
    facts are resolved only through authorised specialist tools."""
    connector: str | None = None
    """Name of the connector (config/connectors.yaml entry) this domain talks
    to. None or "builtin" means no external MCP server — the domain uses
    only inline/builtin tools registered in InlineToolRegistry. One connector
    per domain today — a domain needing multiple connectors is a documented
    extension point."""
    agent_mode: Literal["multi_agent", "react"] = Field(default="multi_agent", alias="mode")
    """Agent graph mode: 'multi_agent' uses deepagents create_deep_agent with
    subagent orchestration (default). 'react' uses LangGraph create_react_agent
    for a lightweight single-agent ReAct loop (no subagent overhead, good for
    vanilla domains with no complex delegation requirements)."""
    prompt_profile: Literal["generic"] = "generic"
    """Which unbreakable directive pack to inject. 'clinic' keeps medical /
    booking concierge rules; 'generic' is domain-boundary + hijack defense only
    — required for non-clinic vanilla harness domains."""
    system_prompt: str = ""
    """Root / single-agent system prompt. Used by react (vanilla) mode as the
    primary instructions. Multi-agent domains typically leave this empty and
    put prompts on each SubagentDef instead."""

    @property
    def mode(self) -> str:
        return self.agent_mode

    subagents: list[SubagentDef] = Field(default_factory=list)
    skills: list[str] = Field(default_factory=list)
    """Paths to skill .md files, resolved relative to the domain config file's
    own directory (see load_domain_def) so a domain's config + skills travel
    together instead of requiring an absolute path per deployment."""
    guardrails: GuardrailDef = Field(default_factory=GuardrailDef)
    behavioral_memory: bool = True
    """Whether chat.py reads/writes behavioral-observation memory for this
    domain. Defaults on (matches today's harness-wide behavior) but is a real
    per-domain switch, not hardcoded — a domain that shouldn't retain
    cross-session behavioral notes (e.g. one with stricter data-retention
    requirements) can opt out via config alone."""
    inline_tools: list[str] = Field(default_factory=list)
    """Names of builtin/inline tools enabled for this domain (e.g.
    ['get_current_datetime', 'search_web']). Owned by the platform
    common-tools-agent when common_agent_enabled is true (multi_agent), or
    attached directly to the single react agent. Empty list = always-on
    tools only — never the full builtin catalog."""

    common_agent_enabled: bool = True
    """When true (default), multi-agent domains get the platform
    common-tools-agent attached automatically with this domain's inline
    tools. When false, that agent is omitted and opt-in builtins are off
    (always-on tools still attach to domain specialists / the react agent).
    Studio can override via DomainCommonAgentConfig."""

    tools: list[str] = Field(default_factory=list)
    """Connector (MCP) tool names for a react-mode domain's single agent —
    the flat-agent equivalent of SubagentDef.tools, which only exists on the
    multi-agent path. Validated against the connector's live tools/list at
    ensure_ready(), so a name the server doesn't expose fails loudly at build
    time rather than mid-conversation. In multi_agent mode these are the
    coordinator's own tools (beside `task`), for lookups that need no
    specialist; subagents still declare their own."""
    mcp_tool_bindings: list[McpToolBinding] = Field(default_factory=list)

    plugin: str | None = None
    """Wrapper plugin (src/plugins/) supplying this domain's tools under
    STANDARD names — so `tools:`/`subagents[].tools` reference
    `create_appointment` rather than whatever this backend calls it, and the
    same prompts work against any conforming backend.

    When set, the wrapper's connector is used and `connector:` is ignored (the
    wrapper already names one; two sources would be ambiguous). Tools the
    domain declares that the wrapper doesn't supply still resolve directly
    from the connector, so a domain can mix standard and raw tools."""

    @model_validator(mode="after")
    def _unique_subagent_names_and_mode(self) -> DomainDef:
        names = [s.name for s in self.subagents]
        dupes = {n for n in names if names.count(n) > 1}
        if dupes:
            raise ValueError(f"duplicate subagent name(s) in domain {self.name!r}: {sorted(dupes)}")
        if self.agent_mode == "multi_agent" and not self.subagents:
            raise ValueError(
                f"domain {self.name!r} has agent_mode='multi_agent' but no subagents; "
                "use mode='react' for single-agent domains"
            )
        return self


def resolve_skill_paths(definition: DomainDef, *, base_dir: Path) -> list[str]:
    """Domain skill paths are written relative to the YAML file in config; this
    turns them into absolute paths the agent builder's FilesystemBackend can
    actually serve."""
    return [str((base_dir / skill).resolve()) for skill in definition.skills]
