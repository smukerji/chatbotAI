from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field


class DeploymentRevisionSummary(BaseModel):
    revision: int
    published_at: datetime
    published_by: str | None = None


class DomainDeploymentResponse(BaseModel):
    domain: str
    draft_revision: int
    live_revision: int
    unpublished_changes: bool
    published_at: datetime | None = None
    published_by: str | None = None
    validation_status: str
    rollback_options: list[DeploymentRevisionSummary] = Field(default_factory=list)


class PublishDomainResponse(DomainDeploymentResponse):
    message: str
