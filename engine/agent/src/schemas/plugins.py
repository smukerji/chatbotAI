from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field


class ToolMappingIn(BaseModel):
    backend_tool: str = Field(min_length=1)
    description_override: str = ""


class CustomToolIn(BaseModel):
    backend_tool: str = Field(min_length=1)
    description_override: str = ""


class PluginCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9-]*$")
    connector: str = Field(min_length=1)
    tool_map: dict[str, ToolMappingIn] = Field(default_factory=dict)
    """standard tool name -> which backend tool serves it. Must cover every
    core standard tool, and every backend tool named must actually exist on
    the connector — both checked before the row is written."""
    custom_tools: list[CustomToolIn] = Field(default_factory=list)
    gated_tools: list[str] = Field(default_factory=list)


class PluginUpdateRequest(BaseModel):
    """Full replacement of the mapping. Partial updates are deliberately not
    supported: a wrapper's value is that it maps a complete contract, and
    patching one entry at a time makes it easy to leave it non-conformant
    between calls."""

    connector: str | None = None
    tool_map: dict[str, ToolMappingIn] | None = None
    custom_tools: list[CustomToolIn] | None = None
    gated_tools: list[str] | None = None


class PluginSummaryResponse(BaseModel):
    id: str
    name: str
    connector: str
    mapped_count: int
    custom_count: int
    gated_tools: list[str]
    created_at: datetime
    updated_at: datetime


class PluginDetailResponse(PluginSummaryResponse):
    tool_map: dict[str, ToolMappingIn]
    custom_tools: list[CustomToolIn]


class ConformanceResponse(BaseModel):
    """What a wrapper does and does not cover, checked against the connector's
    LIVE catalog — so the UI can show an admin exactly what is missing rather
    than a bare pass/fail."""

    plugin: str
    connector: str
    ok: bool
    mapped: list[str]
    custom: list[str]
    missing_core: list[str]
    unknown_backend_tools: list[str]
    unmapped_optional: list[str]


class StandardToolOut(BaseModel):
    name: str
    tier: str
    summary: str
    description: str
    gated: bool
    required_arguments: list[str]


class SuggestedMapping(BaseModel):
    standard_tool: str
    backend_tool: str
    confidence: str = "medium"
    """high | medium | low — surfaced so an admin knows which rows to check
    first rather than re-reading every one."""
    reason: str = ""


class AutoMapRequest(BaseModel):
    connector: str = Field(min_length=1)


class AutoMapResponse(BaseModel):
    """A proposal, not a saved mapping. The UI fills the form with this and the
    admin edits before saving — an LLM matching tool names is a strong first
    draft, not an authority on which backend call books a real appointment."""

    connector: str
    mapped: list[SuggestedMapping]
    unmapped_standard: list[str]
    """Standard tools the model found no backend equivalent for. Core ones
    here mean the wrapper cannot be saved until an admin resolves them."""
    suggested_custom: list[str]
    """Backend tools matching no standard tool. Offered as custom tools so a
    capability isn't silently dropped just because the contract lacks a name
    for it."""


class StandardCatalogResponse(BaseModel):
    """The vocabulary a wrapper maps onto — served so the mapping UI can list
    what needs mapping instead of hardcoding a copy of the catalog."""

    version: int
    tools: list[StandardToolOut]
