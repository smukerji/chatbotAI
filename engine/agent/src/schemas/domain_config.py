from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class SkillCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    instructions: str = ""
    enabled: bool = True


class SkillUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    instructions: str | None = None
    enabled: bool | None = None


class SkillResponse(BaseModel):
    id: str
    domain: str
    name: str
    description: str
    instructions: str
    enabled: bool
    created_at: datetime
    updated_at: datetime


class SkillRecordingFrame(BaseModel):
    """One sampled JPEG frame from a browser screen recording."""

    t_ms: int = Field(ge=0, description="Offset from recording start in milliseconds")
    image_base64: str = Field(
        min_length=1,
        description="Raw base64 of a JPEG image (no data: URL prefix required)",
    )


class SkillAnalyzeRecordingRequest(BaseModel):
    """Client-side recording payload for LLM skill drafting. Frames are not persisted."""

    frames: list[SkillRecordingFrame] = Field(default_factory=list, max_length=24)
    notes: str = Field(default="", max_length=8000)
    duration_ms: int | None = Field(default=None, ge=0)
    title_hint: str = Field(default="", max_length=200)


class SkillAnalyzeRecordingResponse(BaseModel):
    """Draft skill fields plus intermediate analysis for the review UI."""

    intent: str
    steps: list[str] = Field(default_factory=list)
    name: str
    description: str
    instructions: str


class SkillZipSkipEntry(BaseModel):
    name: str
    reason: str


class SkillZipErrorEntry(BaseModel):
    path: str
    reason: str


class SkillZipImportResponse(BaseModel):
    """Summary of a multipart zip import into domain_skills."""

    created: list[SkillResponse] = Field(default_factory=list)
    skipped: list[SkillZipSkipEntry] = Field(default_factory=list)
    errors: list[SkillZipErrorEntry] = Field(default_factory=list)


class RuleCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    condition: str = ""
    action: str = ""
    enabled: bool = True


class RuleUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    condition: str | None = None
    action: str | None = None
    enabled: bool | None = None


class RuleResponse(BaseModel):
    id: str
    domain: str
    name: str
    description: str
    condition: str
    action: str
    enabled: bool
    created_at: datetime
    updated_at: datetime


class SubagentPromptResponse(BaseModel):
    """One of a domain's subagents, with both its config-authored default
    prompt, assigned tools, HITL interrupt gates, procedural memory, and any admin override currently in effect."""

    name: str
    description: str
    default_system_prompt: str
    override_system_prompt: str | None
    tools: list[str] = Field(default_factory=list)
    interrupt_on: list[str] = Field(default_factory=list)
    procedural_memory: bool = False
    """None if no SubagentPromptOverride row exists for this subagent yet —
    the agent runs with default_system_prompt in that case."""
    enabled: bool = True
    """False = excluded from the live agent roster (see SubagentEnabledOverride);
    its prompt/connector overrides above stay intact either way."""


class SubagentPromptUpdateRequest(BaseModel):
    system_prompt: str = Field(min_length=1)


class SubagentEnabledResponse(BaseModel):
    name: str
    enabled: bool


class SubagentEnabledUpdateRequest(BaseModel):
    enabled: bool


class SubagentConnectorRefOut(BaseModel):
    catalog_entry_id: str
    connection_id: str


class SubagentConnectorResponse(BaseModel):
    """One of a domain's subagents, with its config-authored default
    connector binding (if any) and any admin override currently in effect."""

    name: str
    description: str
    default_connector_ref: SubagentConnectorRefOut | None
    override_connector_ref: SubagentConnectorRefOut | None


class SubagentConnectorUpdateRequest(BaseModel):
    catalog_entry_id: str = Field(min_length=1)
    connection_id: str = Field(min_length=1)


class GuardrailSummary(BaseModel):
    tool_call_run_limit: int | None
    tool_call_thread_limit: int | None
    model_call_run_limit: int | None
    model_call_thread_limit: int | None
    pii_types: list[str]
    per_tool_call_limit: int | None = None
    tool_retry_max: int | None = None


class GuardrailUpdateRequest(BaseModel):
    tool_call_run_limit: int | None = None
    tool_call_thread_limit: int | None = None
    model_call_run_limit: int | None = None
    model_call_thread_limit: int | None = None
    pii_types: list[str] = Field(default_factory=list)
    per_tool_call_limit: int | None = None
    tool_retry_max: int | None = None


class LLMConfigSummary(BaseModel):
    model_provider: str | None = None
    model_name: str | None = None
    temperature: float = 0.7
    global_system_prompt: str = ""


class LLMConfigUpdateRequest(BaseModel):
    model_provider: str | None = None
    model_name: str | None = None
    temperature: float = 0.7
    global_system_prompt: str = ""
    custom_model: bool = False
    """When true, allow a model_name that is not in the curated catalog for
    a known provider (LiteLLM / newly released models)."""


class ConnectorSummary(BaseModel):
    """Read-only connector info for the domain-detail page — never includes
    credentials, whether the connector is YAML- or DB-sourced."""

    name: str
    url: str
    auth_type: str


class InlineToolSummary(BaseModel):
    tool_name: str
    description: str
    always_on: bool
    enabled: bool
    config: dict[str, Any] = Field(default_factory=dict)


class InlineToolConfigUpdateRequest(BaseModel):
    enabled: bool = True
    config: dict[str, Any] = Field(default_factory=dict)


class CommonAgentUpdateRequest(BaseModel):
    enabled: bool = True


class CommonAgentSummary(BaseModel):
    name: str = "common-tools-agent"
    enabled: bool = True
    description: str = ""


class DomainConfigAuditEntry(BaseModel):
    id: str
    domain: str
    resource_type: str
    resource_id: str
    action: str
    before: dict[str, Any] | None
    after: dict[str, Any] | None
    user_id: str
    created_at: datetime


class DomainDetailResponse(BaseModel):
    """Everything a single consolidated per-domain page needs in one call:
    guardrails, connector, subagents (with prompt overrides applied), and
    skill/rule/memory counts. Keyed by domain *name*, works uniformly for
    YAML-config and DB-created domains alike (unlike GET
    /domain-admin/domains/{domain_id}, which only covers DB-created domains
    by internal id)."""

    name: str
    agent_mode: str = "multi_agent"
    prompt_profile: str = "generic"
    system_prompt: str = ""
    behavioral_memory: bool
    guardrails: GuardrailSummary
    llm_config: LLMConfigSummary | None = None
    connector: ConnectorSummary | None
    """None if the connector name the domain declares isn't currently
    registered (e.g. it was removed) — surfaced as a gap, not a 500."""
    subagents: list[SubagentPromptResponse]
    inline_tools: list[InlineToolSummary] = Field(default_factory=list)
    common_agent: CommonAgentSummary | None = None
    skill_count: int
    enabled_skill_count: int
    rule_count: int
    enabled_rule_count: int
