"""LLM provider/model catalog — read-only list for admin Studio dropdowns."""

from __future__ import annotations

from fastapi import APIRouter

from src.api.deps import CurrentUser  # noqa: TC001 — FastAPI resolves Depends() at runtime
from src.core.llm_catalog import catalog_payload
from src.schemas.llm_catalog import LLMCatalogResponse

router = APIRouter(prefix="/llm", tags=["llm"])


@router.get(
    "/catalog",
    summary="Curated LLM providers and models available for domain configuration",
)
async def get_llm_catalog(_user: CurrentUser) -> LLMCatalogResponse:
    return LLMCatalogResponse.model_validate(catalog_payload())
