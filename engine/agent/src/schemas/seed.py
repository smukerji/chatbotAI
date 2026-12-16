from __future__ import annotations

from pydantic import BaseModel


class SeedResultItem(BaseModel):
    name: str
    created: bool
    """False when a domain of this name already existed — skipped, not
    recreated, so re-running seed is safe."""
    skills_created: int
    rules_created: int


class SeedResponse(BaseModel):
    results: list[SeedResultItem]


class SeedRequest(BaseModel):
    domains: list[str] | None = None
    include_skills: bool = True
    include_rules: bool = True
