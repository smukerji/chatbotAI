"""Read-only listing of registered domain names, for clients that need to
populate a domain picker (e.g. the admin-users UI's domain-assignment form).
"""

from __future__ import annotations

from fastapi import APIRouter

from src.api.deps import CurrentUser  # noqa: TC001 - FastAPI needs this real at runtime
from src.domains.registry import domain_registry

router = APIRouter(prefix="/domains", tags=["domains"])


@router.get("", summary="List registered domain names")
async def list_domains(_user: CurrentUser) -> list[str]:
    return domain_registry.names()
