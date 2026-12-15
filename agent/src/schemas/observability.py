from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class LangSmithRunOut(BaseModel):
    id: str
    name: str
    run_type: str
    status: str | None = None
    started_at: datetime | None = None
    latency_ms: float | None = None
    error_preview: str | None = None
    total_tokens: int | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    tags: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)
    trace_url: str | None = None


class LangSmithRunsOut(BaseModel):
    langsmith_enabled: bool
    langsmith_project: str
    runs: list[LangSmithRunOut] = Field(default_factory=list)
    message: str | None = None
