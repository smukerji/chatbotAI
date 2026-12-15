from __future__ import annotations

from pydantic import BaseModel, Field


class ObservationResponse(BaseModel):
    key: str
    text: str
    created_at: float
    tags: list[str]


class ObservationCreateRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    tags: list[str] = Field(default_factory=list)
