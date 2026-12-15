"""Request and response contracts for domain messaging channels."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

ChannelProvider = Literal["telegram", "whatsapp"]
InviteType = Literal["individual", "team"]


class ChannelPresentationConfig(BaseModel):
    display_name: str = Field(default="", max_length=120)
    description: str = Field(default="", max_length=512)
    short_description: str = Field(default="", max_length=120)
    welcome_message: str = Field(default="", max_length=2000)
    suggested_prompts: list[str] = Field(default_factory=list, max_length=4)
    commands: list[dict[str, str]] = Field(default_factory=list, max_length=5)
    streaming_enabled: bool = True

    @field_validator("commands")
    @classmethod
    def validate_command_names(cls, commands: list[dict[str, str]]) -> list[dict[str, str]]:
        """Keep Telegram command drafts valid even when another provider ignores them."""
        for command in commands:
            name = str(command.get("command") or "")
            if not name.replace("_", "").isalnum():
                raise ValueError("command names may contain only letters, digits, and underscores")
        return commands


class ChannelConnectionCreate(BaseModel):
    provider: ChannelProvider
    display_name: str = Field(default="", max_length=120)
    bot_token: str = Field(default="", max_length=512)
    transport: str = Field(default="", max_length=64)
    config: ChannelPresentationConfig = Field(default_factory=ChannelPresentationConfig)


class ChannelConnectionUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=120)
    config: ChannelPresentationConfig | None = None
    enabled: bool | None = None


class ChannelTokenRotate(BaseModel):
    bot_token: str = Field(min_length=1, max_length=512)


class ChannelConnectionResponse(BaseModel):
    id: str
    domain: str
    provider: ChannelProvider
    display_name: str
    status: str
    draft_enabled: bool
    enabled: bool
    provider_identity: dict[str, Any]
    draft_config: ChannelPresentationConfig = Field(default_factory=ChannelPresentationConfig)
    live_config: ChannelPresentationConfig = Field(default_factory=ChannelPresentationConfig)
    live_revision: int
    last_verified_at: datetime | None
    last_inbound_at: datetime | None = None
    last_error: str = ""
    participant_count: int = 0
    last_activity_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class ChannelVerifyResponse(BaseModel):
    status: str
    provider_identity: dict[str, Any] = Field(default_factory=dict)
    webhook_url: str = ""


class ChannelPairingChallengeResponse(BaseModel):
    status: str
    qr_png_base64: str = ""
    pairing_code: str = ""
    expires_in_seconds: int = 0
    provider_identity: dict[str, Any] = Field(default_factory=dict)


class ChannelPairingCodeRequest(BaseModel):
    phone: str = Field(min_length=6, max_length=32)


class ChannelInviteCreate(BaseModel):
    invite_type: InviteType = "individual"
    label: str = Field(default="", max_length=120)
    expires_at: datetime | None = None
    max_uses: int | None = Field(default=None, ge=1, le=10_000)


class ChannelInviteResponse(BaseModel):
    id: str
    label: str
    invite_type: InviteType
    revoked: bool
    max_uses: int
    use_count: int
    expires_at: datetime | None
    created_at: datetime


class CreatedChannelInviteResponse(ChannelInviteResponse):
    start_token: str
    deep_link: str


class ChannelParticipantResponse(BaseModel):
    id: str
    display_name: str
    provider_user_id: str
    provider_chat_id: str
    blocked: bool
    enrolled_at: datetime
    last_activity_at: datetime | None


class ChannelDeliveryResponse(BaseModel):
    id: str
    kind: str
    status: str
    provider_message_id: str
    created_at: datetime
    sent_at: datetime | None


class ProviderDescriptor(BaseModel):
    id: ChannelProvider
    name: str
    state: Literal["available", "draft"]
    capabilities: list[str]
    description: str
