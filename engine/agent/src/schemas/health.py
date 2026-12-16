from __future__ import annotations

from pydantic import BaseModel

from src.core.config import Environment


class HealthResponse(BaseModel):
    status: str
    environment: Environment
    version: str


class ReadinessCheck(BaseModel):
    ok: bool
    detail: str | None = None


class ReadinessResponse(BaseModel):
    ready: bool
    checks: dict[str, ReadinessCheck]
