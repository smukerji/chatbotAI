"""Schemas for GET /llm/catalog — curated provider/model options for Studio."""

from __future__ import annotations

from pydantic import BaseModel, Field


class LLMModelOption(BaseModel):
    id: str
    label: str


class LLMProviderOption(BaseModel):
    id: str
    label: str
    default_model: str
    configured: bool = False
    models: list[LLMModelOption] = Field(default_factory=list)


class LLMCatalogDefaults(BaseModel):
    provider: str
    model: str


class LLMCatalogResponse(BaseModel):
    providers: list[LLMProviderOption]
    defaults: LLMCatalogDefaults
