"""Editable per-domain overlay: skills and rules a domain-admin manages
through the API, layered on top of the YAML-declared domain itself.

`domain` here is always a name already registered in DomainRegistry (see
config/domains/*.yaml) — these tables don't define which domains exist,
only extra config attached to one. Validated the same way admin_users.py
validates domain assignment: against domain_registry.names() at the API
layer, not a DB foreign key (the registry is config-loaded, not a table).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, Float, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class DomainConfigAudit(Base):
    """Append-only log of every mutating domain-config write (skills, rules,
    guardrails, LLM config, inline tools, subagent prompts) — the one
    concrete answer to "how do we roll back a bad domain edit without a DB
    restore": read the prior row's `before` value and re-apply it through
    the normal API. Deliberately a single generic table across all six
    overlay models rather than one audit table per model — a bad edit is a
    bad edit regardless of which config surface it touched, and admins
    reviewing history want one timeline per domain, not six to check."""

    __tablename__ = "domain_config_audit"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    resource_type: Mapped[str] = mapped_column(String)
    """e.g. "skill", "rule", "guardrails", "llm_config", "inline_tool", "subagent_prompt"."""
    resource_id: Mapped[str] = mapped_column(String, default="")
    """The mutated row's own id, or "" for singleton overlays (guardrails/llm_config)."""
    action: Mapped[str] = mapped_column(String)
    """"create" | "update" | "delete"."""
    before: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    after: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    user_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, index=True)


class DomainDeployment(Base):
    """The release pointer for a domain's deployable configuration.

    Domain configuration tables remain the editable draft workspace.  A live
    turn reads the immutable ``live_snapshot`` instead, which prevents a
    saved Studio edit from changing customer traffic before publish.
    """

    __tablename__ = "domain_deployments"

    domain: Mapped[str] = mapped_column(String, primary_key=True)
    draft_revision: Mapped[int] = mapped_column(Integer, default=1)
    live_revision: Mapped[int] = mapped_column(Integer, default=1)
    draft_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    live_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    published_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    published_by: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainDeploymentRevision(Base):
    """An immutable published snapshot. Secrets are intentionally excluded."""

    __tablename__ = "domain_deployment_revisions"
    __table_args__ = (UniqueConstraint("domain", "revision", name="uq_domain_deployment_revision"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    revision: Mapped[int] = mapped_column(Integer)
    snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    published_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    published_by: Mapped[str | None] = mapped_column(String, nullable=True)


class DomainSkill(Base):
    __tablename__ = "domain_skills"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    description: Mapped[str] = mapped_column(Text, default="")
    instructions: Mapped[str] = mapped_column(Text, default="")
    """Freeform guidance injected into the domain's agent prompt when enabled."""
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainRule(Base):
    __tablename__ = "domain_rules"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    description: Mapped[str] = mapped_column(Text, default="")
    condition: Mapped[str] = mapped_column(Text, default="")
    """Freeform natural-language condition (e.g. "when booking a same-day
    appointment") — not a compiled expression; interpreted by the agent as
    prompt context, same as instructions above."""
    action: Mapped[str] = mapped_column(Text, default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class SubagentPromptOverride(Base):
    """One subagent's replacement system_prompt for a domain — applies to
    both YAML-declared and DB-created domains alike (see
    ConfigDomainPlugin.ensure_ready's prompt_overrides param), so a domain's
    original system_prompt (wherever it's authored) is always the *default*,
    overridable here without touching config/domains/*.yaml or a Domain row's
    subagents JSON directly."""

    __tablename__ = "subagent_prompt_overrides"
    __table_args__ = (
        UniqueConstraint("domain", "subagent_name", name="uq_subagent_prompt_override"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    subagent_name: Mapped[str] = mapped_column(String)
    system_prompt: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class SubagentConnectorOverride(Base):
    """One subagent's replacement connector binding for a domain — points it
    at a specific DomainCatalogConnection instead of the domain's default
    Domain.connector or its config-authored SubagentDef.connector_ref.
    Same override-table shape as SubagentPromptOverride above."""

    __tablename__ = "subagent_connector_overrides"
    __table_args__ = (
        UniqueConstraint("domain", "subagent_name", name="uq_subagent_connector_override"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    subagent_name: Mapped[str] = mapped_column(String)
    catalog_entry_id: Mapped[str] = mapped_column(String)
    connection_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class SubagentEnabledOverride(Base):
    """One subagent's enabled/disabled state for a domain — excludes it from
    the live agent roster at ensure_ready() time when False, while leaving
    any SubagentPromptOverride/SubagentConnectorOverride rows for it intact
    so re-enabling restores everything with no re-entry. Same override-table
    shape as SubagentPromptOverride above; no row means enabled (default)."""

    __tablename__ = "subagent_enabled_overrides"
    __table_args__ = (
        UniqueConstraint("domain", "subagent_name", name="uq_subagent_enabled_override"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    subagent_name: Mapped[str] = mapped_column(String)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainGuardrailOverride(Base):
    """Editable guardrail limits and PII masks for a domain."""

    __tablename__ = "domain_guardrail_overrides"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, unique=True, index=True)
    tool_call_run_limit: Mapped[int | None] = mapped_column(Integer, nullable=True)
    tool_call_thread_limit: Mapped[int | None] = mapped_column(Integer, nullable=True)
    model_call_run_limit: Mapped[int | None] = mapped_column(Integer, nullable=True)
    model_call_thread_limit: Mapped[int | None] = mapped_column(Integer, nullable=True)
    pii_types: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainLLMConfigOverride(Base):
    """Editable LLM provider, model selection, temperature, and global system prompt overlay for a domain."""

    __tablename__ = "domain_llm_config_overrides"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, unique=True, index=True)
    model_provider: Mapped[str | None] = mapped_column(String, nullable=True)
    model_name: Mapped[str | None] = mapped_column(String, nullable=True)
    temperature: Mapped[float] = mapped_column(Float, default=0.7)
    global_system_prompt: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainInlineToolConfig(Base):
    """Per-domain configuration for individual builtin/inline tools.

    An admin can enable/disable any builtin tool for a specific domain and
    supply tool-specific config (e.g. a webhook URL for call_http, a specific
    API key ref for search_web). The `config` JSON blob is tool-specific and
    is passed as kwargs to the tool factory at ensure_ready() time.

    A row only exists when an admin has explicitly configured a tool.
    Enabled=True with an empty config is valid — it means "use tool defaults".
    """

    __tablename__ = "domain_inline_tool_configs"
    __table_args__ = (
        UniqueConstraint("domain", "tool_name", name="uq_domain_inline_tool_configs_domain_tool"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    domain: Mapped[str] = mapped_column(String, index=True)
    tool_name: Mapped[str] = mapped_column(String)
    """Must match a name in BUILTIN_TOOLS (src/tools/builtins.py) or a
    registered ToolPlugin tool name."""
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    """Tool-specific configuration — interpreted by each tool's factory.
    Examples:
      call_http: {"default_headers": {"Authorization": "Bearer ${WEBHOOK_TOKEN}"}}
      search_web: {"max_results": 3}
    """
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )


class DomainCommonAgentConfig(Base):
    """Per-domain master switch for the platform common-tools-agent.

    No row means "use DomainDef.common_agent_enabled" (default True). A row
    lets Studio enable/disable the agent for YAML and DB domains alike
    without rewriting domain YAML.
    """

    __tablename__ = "domain_common_agent_configs"

    domain: Mapped[str] = mapped_column(String, primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
