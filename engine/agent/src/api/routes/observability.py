"""Harness-wide LangSmith trace viewer for the admin dashboard — super-admin
only, since traces span every domain, not one an individual domain_admin
administers.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from src.api.deps import require_super_admin
from src.core.langsmith_logs import fetch_recent_langsmith_runs
from src.schemas.observability import (
    LangSmithRunsOut,  # noqa: TC001 - FastAPI needs this real at runtime
)

router = APIRouter(
    prefix="/observability", tags=["observability"], dependencies=[Depends(require_super_admin)]
)


@router.get("/langsmith-runs", summary="Recent LangSmith traces across all domains")
async def langsmith_runs(limit: int = 25) -> LangSmithRunsOut:
    safe_limit = max(1, min(limit, 50))
    return await fetch_recent_langsmith_runs(limit=safe_limit)
