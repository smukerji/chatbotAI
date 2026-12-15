"""DB-backed domains — created live through the admin UI, as an alternative
to hand-authoring config/domains/*.yaml. Stores the same shape DomainDef
(src/domains/schema.py) expects, as JSON, so a DB row and a YAML file are
interchangeable inputs to ConfigDomainPlugin: startup loads YAML domains,
then DB domains, into the same DomainRegistry (see src/domains/loader.py's
load_domains_dir and the new load_db_domains counterpart).

`subagents`/`guardrails` are stored as JSON rather than normalized tables —
they're read as a whole (parsed back into DomainDef) and written as a whole
(the create route accepts the full shape at once), never queried by
sub-field, so normalizing them would only add join complexity with no
matching access pattern.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class Domain(Base):
    __tablename__ = "domains"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    name: Mapped[str] = mapped_column(String, unique=True, index=True)
    """Must not collide with a YAML-loaded domain's name either — enforced
    at the API layer against domain_registry.names() (which reflects both
    sources once loaded), not just this table's own uniqueness."""
    external_bot_id: Mapped[str | None] = mapped_column(
        String(64), nullable=True, unique=True, index=True
    )
    """The Torri app's chatbot id this engine agent serves (one bot = one agent).
    Set by the Torri app via PUT /engine/bots/{bot_id}/link."""
    business_id: Mapped[str | None] = mapped_column(String, nullable=True, index=True)
    """The clinic this agent speaks for, when it is a clinic agent.

    NULL for every non-clinic domain, which is why this is a plain nullable
    column rather than a required FK — the harness serves domains that have no
    tenant at all. When set, the chat turn resolves the clinic's live profile,
    persona, roster and booking rules and injects them as the agent's context,
    so the prompt is never a frozen copy of facts that have since changed.

    Deliberately not a ForeignKey: `domains` is a harness table and `clinic` a
    clinical one, and the harness must stay loadable against a database where
    the clinical schema has not been migrated in.
    """

    connector: Mapped[str | None] = mapped_column(String, nullable=True)
    """Name of an already-registered connector (config/connectors.yaml).
    None or "builtin" means no external MCP server — inline tools only.
    Domain creation may omit this for vanilla/builtin-tool domains."""
    agent_mode: Mapped[str] = mapped_column(String, default="multi_agent")
    """Agent graph mode: 'multi_agent' (deepagents subagent orchestration,
    default) or 'react' (pure LangGraph ReAct, single-agent, no subagents)."""
    prompt_profile: Mapped[str] = mapped_column(String, default="generic")
    """'generic' — selects the unbreakable directive pack."""
    system_prompt: Mapped[str] = mapped_column(Text, default="")
    """Root system prompt for react-mode domains (multi-agent leaves this empty)."""

    @property
    def mode(self) -> str:
        return self.agent_mode

    inline_tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    """Names of enabled builtin/inline tools for this domain (e.g.
    ['get_current_datetime', 'search_web']). Owned by the common-tools-agent
    when common_agent_enabled is true. Empty = always-on only."""
    common_agent_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    """Default True — attach the platform common-tools-agent. Studio can
    flip this (and DomainCommonAgentConfig overlays YAML domains)."""
    tools: Mapped[list[str]] = mapped_column(JSON, default=list)
    """Connector (MCP) tool names for a react-mode domain's single agent —
    the flat equivalent of the per-subagent `tools` lists that multi_agent
    domains carry inside `subagents`. Ignored in multi_agent mode."""
    mcp_tool_bindings: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    plugin: Mapped[str | None] = mapped_column(String, nullable=True)
    """Wrapper plugin supplying this domain's tools under standard names.
    When set, the wrapper's connector is used and `connector` is ignored."""
    subagents: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    skills: Mapped[list[str]] = mapped_column(JSON, default=list)
    guardrails: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    behavioral_memory: Mapped[bool] = mapped_column(Boolean, default=True)
    business_answers: Mapped[dict[str, str] | None] = mapped_column(JSON, nullable=True)
    """Template fillable-answers captured at owner onboarding, kept around so
    the owner can re-edit them post-activation (the prompt is rebuilt from
    these, not just the one-shot system_prompt they produced at Activate)."""
    template_id: Mapped[str | None] = mapped_column(String, nullable=True)
    """The DomainTemplate this Domain was activated from, if any (None for
    admin-created domains). Lets the owner-facing Customize surface re-fetch
    fillable_schema/safety_toggle_schema to rebuild its edit forms — the
    activation-time system_prompt is a one-shot fill, not a live link."""
    paused_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    """Set when a Business Owner turns their assistant off; owner chat (not
    admin chat) refuses to run turns while this is set. None = active."""
    created_by_user_id: Mapped[str] = mapped_column(String)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow
    )
