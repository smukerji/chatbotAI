"""Request/response shapes for the Templates catalog — the bridge between
Platform team (who author templates via "Save as Template" on a working
Domain) and Business Owners (who only ever pick from and lightly customize
one). See src/api/routes/domain_admin.py::save_as_template and
src/api/routes/owner_onboarding.py.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


class FillableField(BaseModel):
    """One question in the Business Owner's "tell us about your business"
    form. `key` matches a {{key}} placeholder in the template's
    system_prompt_template."""

    key: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9_]+$")
    label: str
    help_text: str = ""
    kind: Literal["text", "textarea"] = "text"
    required: bool = True


class SafetyToggle(BaseModel):
    """One plain-language safety switch. `guardrail_patch` is merged onto the
    template's base_guardrails when `default` (or the Business Owner's
    override) is true."""

    key: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9_]+$")
    label: str
    default: bool = True
    guardrail_patch: dict[str, Any] = Field(default_factory=dict)


class SaveAsTemplateRequest(BaseModel):
    domain_id: str
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9-]*$")
    display_name: str = Field(min_length=1, max_length=200)
    display_description: str = ""
    category: str = "general"
    fillable_schema: list[FillableField] = Field(default_factory=list)
    safety_toggle_schema: list[SafetyToggle] = Field(default_factory=list)


class TemplateCardResponse(BaseModel):
    """What a Business Owner sees on the template picker — no technical
    fields (no connector/plugin/agent_mode) at all."""

    id: str
    name: str
    display_name: str
    display_description: str
    category: str


class TemplateDetailResponse(BaseModel):
    """Fetched once a Business Owner has picked a template, to render the
    "tell us about your business" form and safety toggles. Still no
    connector/plugin/agent_mode/tool names — only the fillable/toggle
    schemas, which are already business language by construction."""

    id: str
    name: str
    display_name: str
    display_description: str
    category: str
    fillable_schema: list[FillableField]
    safety_toggle_schema: list[SafetyToggle]


class TemplateAdminResponse(BaseModel):
    """Platform-team view of a template — includes the technical assembly,
    for the internal Templates catalog (§4.2 of the provisioning plan)."""

    id: str
    name: str
    display_name: str
    display_description: str
    category: str
    source_domain_id: str | None
    agent_mode: str
    connector: str | None
    plugin: str | None
    fillable_schema: list[FillableField]
    safety_toggle_schema: list[SafetyToggle]
    activation_count: int
    created_at: datetime
    updated_at: datetime
