"""Seed definitions for POST /domain-admin/seed-templates — a small, fixed
set of hand-built DomainTemplates so the Business Owner onboarding flow has
something real to activate against in local dev/demo environments, without
requiring a Platform-team admin to build one by hand first via "Save as
Template" every time the DB is reset.

Each entry is intentionally small and generic (not clinic-specific) since
templates are the business-owner-facing layer — see
docs/agent-harness-architecture.md and the provisioning-redesign plan's
two-tier model for why these stay deliberately un-technical in their
fillable/safety-toggle copy.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class SeedFillableField:
    key: str
    label: str
    help_text: str = ""
    kind: str = "text"
    required: bool = True


@dataclass
class SeedSafetyToggle:
    key: str
    label: str
    default: bool = True
    guardrail_patch: dict[str, Any] = field(default_factory=dict)


@dataclass
class SeedTemplate:
    name: str
    display_name: str
    display_description: str
    category: str
    system_prompt_template: str
    fillable_schema: list[SeedFillableField]
    safety_toggle_schema: list[SeedSafetyToggle] = field(default_factory=list)
    agent_mode: str = "react"
    prompt_profile: str = "generic"
    connector: str | None = "builtin"
    inline_tools: list[str] = field(default_factory=lambda: ["get_current_datetime"])
    base_guardrails: dict[str, Any] = field(
        default_factory=lambda: {"tool_call_run_limit": 20, "model_call_run_limit": 25}
    )


SEED_TEMPLATES: list[SeedTemplate] = [
    SeedTemplate(
        name="faq-support",
        display_name="Answer questions about your business",
        display_description=(
            "A friendly assistant that answers customer questions using your business info."
        ),
        category="faq",
        system_prompt_template=(
            "You are the assistant for {{business_name}}. "
            "Business hours: {{hours}}. "
            "Here is what customers should know: {{about}}. "
            "Be warm and helpful. Only discuss topics related to {{business_name}} — "
            "politely decline anything else."
        ),
        fillable_schema=[
            SeedFillableField(
                key="business_name",
                label="Business name",
                help_text="What should your assistant call your business?",
            ),
            SeedFillableField(
                key="hours",
                label="Business hours",
                help_text="e.g. Mon-Fri 9am-5pm",
            ),
            SeedFillableField(
                key="about",
                label="Tell us about your business",
                help_text="Services, products, or anything customers commonly ask about.",
                kind="textarea",
            ),
        ],
        safety_toggle_schema=[
            SeedSafetyToggle(
                key="protect_contact_info",
                label="Never share a customer's email address back to them or anyone else",
                default=True,
                guardrail_patch={"pii_types": ["email"]},
            ),
        ],
    ),
    SeedTemplate(
        name="booking-assistant",
        display_name="Book appointments",
        display_description=(
            "Helps customers book, ask about, or cancel appointments during your hours."
        ),
        category="booking",
        system_prompt_template=(
            "You are the booking assistant for {{business_name}}. "
            "Appointments are available: {{hours}}. "
            "Cancellation policy: {{cancellation_policy}}. "
            "Always confirm the customer's requested time before treating a booking as final. "
            "Be clear, friendly, and never invent availability you don't know."
        ),
        fillable_schema=[
            SeedFillableField(
                key="business_name",
                label="Business name",
            ),
            SeedFillableField(
                key="hours",
                label="Appointment hours",
                help_text="When can customers book?",
            ),
            SeedFillableField(
                key="cancellation_policy",
                label="Cancellation policy",
                help_text="What should customers know if they need to cancel or reschedule?",
                kind="textarea",
                required=False,
            ),
        ],
        safety_toggle_schema=[
            SeedSafetyToggle(
                key="confirm_cancellations",
                label="Always let a real person confirm a cancellation before it happens",
                default=True,
                guardrail_patch={},
            ),
            SeedSafetyToggle(
                key="protect_contact_info",
                label="Never share a customer's email address back to them or anyone else",
                default=True,
                guardrail_patch={"pii_types": ["email"]},
            ),
        ],
    ),
]
