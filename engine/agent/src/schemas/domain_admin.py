"""Request/response shapes for super-admin domain provisioning — creating a
brand-new domain (subagents, tools, guardrails), distinct from
schemas/domain_config.py's skill/rule editing on an *existing* domain.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class DomainConnectorUpdateRequest(BaseModel):
    connector: str | None = None
    """None or 'builtin' = connector-free / inline-tools-only domain. Same
    semantics as DomainCreateRequest.connector — see set_domain_connector."""


class DomainDeleteRequest(BaseModel):
    confirmation: str = Field(min_length=1, max_length=100)


class DomainDeleteResponse(BaseModel):
    deleted_domain: str


class SubagentConnectorRefCreate(BaseModel):
    catalog_entry_id: str
    connection_id: str
    """Always a concrete DomainCatalogConnection id — the Studio selector
    resolves "domain default connector" to a specific connection before
    saving, never a bare catalog_entry_id (see SubagentConnectorRef)."""


class McpToolBindingCreate(BaseModel):
    catalog_entry_id: str
    connection_id: str
    source_tool: str
    exposed_name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*__[a-z0-9][a-z0-9-_]*$")
    enabled: bool = True
    interrupt_on: bool = False


class SubagentCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = ""
    system_prompt: str = Field(min_length=1)
    tools: list[str] = Field(default_factory=list)
    interrupt_on: list[str] = Field(default_factory=list)
    procedural_memory: bool = False
    connector_ref: SubagentConnectorRefCreate | None = None
    """None (default) = this subagent's tools resolve against the domain's
    connector. Set = resolve against this specific catalog connection
    instead — see src/domains/schema.py's SubagentConnectorRef."""

    @model_validator(mode="after")
    def _interrupt_on_subset_of_tools(self) -> SubagentCreate:
        unknown = [t for t in self.interrupt_on if t not in self.tools]
        if unknown:
            raise ValueError(f"interrupt_on references tool(s) not in tools: {unknown}")
        return self


class GuardrailsCreate(BaseModel):
    tool_call_run_limit: int | None = None
    tool_call_thread_limit: int | None = None
    model_call_run_limit: int | None = None
    model_call_thread_limit: int | None = None
    pii_types: list[str] = Field(default_factory=list)
    per_tool_call_limit: int | None = None
    """Deterministic cap on calls to any ONE tool per subagent run — see
    GuardrailConfig.per_tool_call_limit. Independent of tool_call_run_limit,
    which only caps the total across every tool combined."""
    tool_retry_max: int | None = 2
    """Retries before a failing tool's error is handed back to the model as a
    ToolMessage instead of ending the turn — see GuardrailConfig.tool_retry_max."""


class BuiltinToolCatalogItem(BaseModel):
    """Catalog entry for the domain-provisioning UI inline-tool picker."""

    name: str
    description: str
    always_on: bool
    label: str = ""
    """Short, human-facing name for Studio / create wizards."""


class DomainCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9-]*$")
    """Lowercase, hyphen-separated — matches the convention YAML domain names
    already use (e.g. "clinic"), and is used directly in URL paths
    (/domains/{name}/...) elsewhere in the API."""
    connector: str | None = None
    """None or 'builtin' = connector-free / inline-tools-only domain."""
    agent_mode: Literal["multi_agent", "react"] = "multi_agent"
    prompt_profile: Literal["generic"] = "generic"
    system_prompt: str = ""
    """Required for react mode as the single-agent root prompt."""
    inline_tools: list[str] = Field(default_factory=list)
    tools: list[str] = Field(default_factory=list)
    """Connector (MCP) tool names for a react domain's single agent. Validated
    against the connector's live catalog when the agent is built. Ignored in
    multi_agent mode, where each subagent declares its own tools."""
    mcp_tool_bindings: list[McpToolBindingCreate] = Field(default_factory=list)
    plugin: str | None = None
    """Wrapper plugin supplying this domain's tools under STANDARD names. When
    set, `tools`/`subagents[].tools` use standard names (create_appointment)
    rather than backend names, and the wrapper's connector is used."""
    subagents: list[SubagentCreate] = Field(default_factory=list)
    guardrails: GuardrailsCreate = Field(default_factory=GuardrailsCreate)
    behavioral_memory: bool = True

    @model_validator(mode="after")
    def _mode_shape(self) -> DomainCreateRequest:
        if self.agent_mode == "multi_agent" and not self.subagents:
            raise ValueError("multi_agent domains require at least one subagent")
        if self.agent_mode == "react" and not (self.system_prompt or "").strip():
            raise ValueError("react domains require a non-empty system_prompt")
        return self


class DomainSummaryResponse(BaseModel):
    id: str
    name: str
    connector: str | None
    agent_mode: str = "multi_agent"
    inline_tools: list[str] = Field(default_factory=list)
    tools: list[str] = Field(default_factory=list)
    mcp_tool_bindings: list[McpToolBindingCreate] = Field(default_factory=list)
    plugin: str | None = None
    subagent_count: int
    behavioral_memory: bool
    created_at: datetime
    updated_at: datetime


class DomainDetailResponse(BaseModel):
    id: str
    name: str
    connector: str | None
    agent_mode: str = "multi_agent"
    prompt_profile: str = "generic"
    system_prompt: str = ""
    inline_tools: list[str] = Field(default_factory=list)
    tools: list[str] = Field(default_factory=list)
    mcp_tool_bindings: list[McpToolBindingCreate] = Field(default_factory=list)
    plugin: str | None = None
    subagents: list[SubagentCreate]
    guardrails: GuardrailsCreate
    behavioral_memory: bool
    created_at: datetime
    updated_at: datetime
