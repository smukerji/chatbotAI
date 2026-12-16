from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from src.schemas.chat import ChatRequest


class PublicCapabilityPolicy(BaseModel):
    mode: Literal["model_only", "approved_read", "approved_mutation"] = "approved_mutation"
    allowed_tools: list[str] = Field(default_factory=list)
    mutation_tools: list[str] = Field(default_factory=list)


class PublicPresentationProfile(BaseModel):
    template: Literal["focused", "concierge", "editorial"] = "focused"
    display_name: str = Field(default="", max_length=120)
    logo_url: str = Field(default="", max_length=2048)
    welcome_title: str = Field(default="", max_length=160)
    welcome_body: str = Field(default="", max_length=500)
    suggested_prompts: list[str] = Field(default_factory=list, max_length=4)
    support_url: str = Field(default="", max_length=2048)
    privacy_url: str = Field(default="", max_length=2048)


class PublicAgentTemplateResponse(BaseModel):
    id: str
    name: str
    description: str
    profile: PublicPresentationProfile


class PublicAgentUpsertRequest(BaseModel):
    enabled: bool = False
    slug: str = Field(default="", max_length=120)
    password: str | None = Field(default=None, min_length=8, max_length=256)
    capability_policy: PublicCapabilityPolicy = Field(default_factory=PublicCapabilityPolicy)
    presentation_profile: PublicPresentationProfile = Field(
        default_factory=PublicPresentationProfile
    )


class DeployPublicAgentRequest(PublicAgentUpsertRequest):
    """Promotes the saved public draft after readiness checks pass."""


class PublicAgentResponse(BaseModel):
    public_id: str
    domain: str
    slug: str
    enabled: bool
    live_revision: int
    execution_mode: str
    capability_policy: PublicCapabilityPolicy
    presentation_profile: PublicPresentationProfile = Field(
        default_factory=PublicPresentationProfile
    )
    deployment_ready: bool = False
    readiness_issues: list[str] = Field(default_factory=list)


class CreatePublicInviteRequest(BaseModel):
    label: str = Field(default="", max_length=120)
    expires_at: datetime | None = None
    max_uses: int | None = Field(default=None, ge=1, le=10_000)


class PublicInviteResponse(BaseModel):
    id: str
    label: str
    revoked: bool
    max_uses: int | None
    use_count: int
    expires_at: datetime | None
    created_at: datetime


class CreatedPublicInviteResponse(PublicInviteResponse):
    code: str
    """Shown only in the creation response; the database stores only its hash."""


class PublicAccessRequest(BaseModel):
    invite_code: str = Field(min_length=8, max_length=256)
    password: str = Field(min_length=8, max_length=256)


class PublicAccessResponse(BaseModel):
    public_id: str
    session_expires_at: datetime


class PublicChatRequest(ChatRequest):
    domain: str = ""
    """Ignored: public routes resolve the domain from the immutable public ID."""
