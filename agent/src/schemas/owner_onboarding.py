"""Request/response shapes for the Business Owner onboarding flow. Every
field here is business language — no connector/plugin/agent_mode/tool names
anywhere in this file. See src/api/routes/owner_onboarding.py.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class ActivateAssistantRequest(BaseModel):
    template_id: str
    business_answers: dict[str, str] = Field(default_factory=dict)
    """key -> answer, keyed by the template's fillable_schema `key`s."""
    safety_toggle_overrides: dict[str, bool] = Field(default_factory=dict)
    """key -> on/off, keyed by the template's safety_toggle_schema `key`s.
    A key not present here uses the template's declared default."""
    assistant_name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9-]*$")
    """The Domain.name this activation creates — a business-facing slug the
    onboarding flow suggests from business_answers['business_name'], shown
    to the Business Owner as just "your assistant's ID", not a technical
    concept."""


class AssistantSummaryResponse(BaseModel):
    """The plain-English review-step summary — sentences, not a technical
    diff. See owner_onboarding.py::_build_summary."""

    headline: str
    capabilities: list[str]
    boundaries: list[str]


class MyAssistantResponse(BaseModel):
    domain_id: str
    assistant_name: str
    is_live: bool
    template_display_name: str
    business_answers: dict[str, str]
    safety_toggles: list[dict[str, Any]]
    """[{key, label, enabled}] — rendered as the plain-language toggle list
    on the "My Assistant" screen."""


class InstructionsResponse(BaseModel):
    """ "How it talks" — the freeform tone/extra-instructions panel."""

    extra_instructions: str


class InstructionsUpdateRequest(BaseModel):
    extra_instructions: str = Field(default="", max_length=4000)


class BusinessInfoFieldResponse(BaseModel):
    """One fillable-answer field, its current value, and enough of the
    template's own field metadata (label/help_text/kind/required) to render
    the same form the owner filled in at onboarding, now pre-filled."""

    key: str
    label: str
    help_text: str = ""
    kind: str = "text"
    required: bool = True
    value: str = ""


class BusinessInfoResponse(BaseModel):
    fields: list[BusinessInfoFieldResponse]


class BusinessInfoUpdateRequest(BaseModel):
    business_answers: dict[str, str] = Field(default_factory=dict)


class OwnerRuleResponse(BaseModel):
    id: str
    name: str
    description: str
    condition: str
    action: str
    enabled: bool


class OwnerRuleCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    condition: str = ""
    action: str = ""
    enabled: bool = True


class OwnerRuleUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    condition: str | None = None
    action: str | None = None
    enabled: bool | None = None


class CapabilityResponse(BaseModel):
    """One toggleable "thing it can do" — a builtin tool, described in plain
    language, restricted to the template's own allowlist (an owner can never
    turn on a capability their template didn't offer)."""

    key: str
    label: str
    description: str = ""
    always_on: bool
    enabled: bool


class SafetyToggleResponse(BaseModel):
    key: str
    label: str
    enabled: bool


class SafetyUpdateRequest(BaseModel):
    safety_toggle_overrides: dict[str, bool] = Field(default_factory=dict)


class PauseStateResponse(BaseModel):
    is_live: bool
    paused_at: str | None = None


class ActivityFeedEntry(BaseModel):
    """One plain-language line for the owner's activity feed — "You changed
    your business hours — yesterday", never a raw before/after diff."""

    id: str
    summary: str
    created_at: str
