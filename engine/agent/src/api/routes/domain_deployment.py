"""Explicit release controls for domain configuration drafts."""

from __future__ import annotations

from datetime import datetime
from typing import Any, cast

from fastapi import APIRouter, HTTPException, Request, status
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep  # noqa: TC001 - FastAPI resolves annotations
from src.channels.admin import activate_domain_channels
from src.domains.deployment import deployment_status, ensure_deployment
from src.domains.loader import register_db_domain
from src.domains.registry import domain_registry
from src.models.domain import Domain
from src.models.domain_config import DomainDeploymentRevision
from src.schemas.domain_deployment import (
    DeploymentRevisionSummary,
    DomainDeploymentResponse,
    PublishDomainResponse,
)

router = APIRouter(prefix="/domains/{domain}", tags=["domain-deployment"])


def _scope(domain: str, user: CurrentUser) -> None:
    if domain not in domain_registry.names():
        raise HTTPException(status_code=404, detail=f"unknown domain {domain!r}")
    if not user.can_administer(domain):
        raise HTTPException(status_code=403, detail=f"not authorized for domain {domain!r}")


def _validate(snapshot: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    llm = snapshot.get("llm")
    if llm is not None and not isinstance(llm.get("temperature", 0.7), (int, float)):
        errors.append("model temperature must be numeric")
    for binding in snapshot.get("subagent_connectors", []):
        if not binding.get("catalog_entry_id") or not binding.get("connection_id"):
            errors.append("every explicit subagent connection needs a catalog entry and connection")
    return errors


async def _response(
    session: SessionDep, domain: str, *, message: str | None = None
) -> DomainDeploymentResponse | PublishDomainResponse:
    deployment, changed = await deployment_status(session, domain)
    revisions = (
        (
            await session.execute(
                select(DomainDeploymentRevision)
                .where(DomainDeploymentRevision.domain == domain)
                .order_by(DomainDeploymentRevision.revision.desc())
            )
        )
        .scalars()
        .all()
    )
    data = {
        "domain": domain,
        "draft_revision": deployment.draft_revision,
        "live_revision": deployment.live_revision,
        "unpublished_changes": changed or deployment.draft_snapshot != deployment.live_snapshot,
        "published_at": deployment.published_at,
        "published_by": deployment.published_by,
        "validation_status": "valid"
        if not _validate(deployment.draft_snapshot or {})
        else "invalid",
        "rollback_options": [
            DeploymentRevisionSummary(
                revision=row.revision, published_at=row.published_at, published_by=row.published_by
            )
            for row in revisions
        ],
    }
    return (
        PublishDomainResponse(**data, message=message)
        if message
        else DomainDeploymentResponse(**data)
    )


@router.get("/deployment", response_model=DomainDeploymentResponse)
async def get_deployment(
    domain: str, user: CurrentUser, session: SessionDep
) -> DomainDeploymentResponse:
    _scope(domain, user)
    response = await _response(session, domain)
    await session.commit()
    return response


@router.post("/publish", response_model=PublishDomainResponse)
async def publish_domain(
    domain: str, request: Request, user: CurrentUser, session: SessionDep
) -> PublishDomainResponse:
    _scope(domain, user)
    deployment, _ = await deployment_status(session, domain)
    errors = _validate(deployment.draft_snapshot or {})
    if errors:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=errors)
    next_revision = deployment.live_revision + 1
    deployment.live_revision = next_revision
    deployment.live_snapshot = dict(deployment.draft_snapshot or {})
    deployment.draft_revision = next_revision
    deployment.published_at = datetime.utcnow()
    deployment.published_by = user.id
    session.add(
        DomainDeploymentRevision(
            domain=domain,
            revision=next_revision,
            snapshot=deployment.live_snapshot,
            published_by=user.id,
        )
    )
    await session.commit()
    await activate_domain_channels(
        session, domain=domain, revision=next_revision, snapshot=deployment.live_snapshot or {}
    )
    await session.commit()
    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is not None:
        register_db_domain(domain_row)
    request.app.state.agent_runtime.invalidate_domain(domain)
    return cast(
        "PublishDomainResponse",
        await _response(
            session,
            domain,
            message="Live for new conversations. Existing in-flight chats continue on their original revision.",
        ),
    )


@router.post("/rollback/{revision}", response_model=PublishDomainResponse)
async def rollback_domain(
    domain: str, revision: int, request: Request, user: CurrentUser, session: SessionDep
) -> PublishDomainResponse:
    _scope(domain, user)
    deployment = await ensure_deployment(session, domain)
    prior = (
        await session.execute(
            select(DomainDeploymentRevision).where(
                DomainDeploymentRevision.domain == domain,
                DomainDeploymentRevision.revision == revision,
            )
        )
    ).scalar_one_or_none()
    if prior is None:
        raise HTTPException(status_code=404, detail=f"published revision {revision} was not found")
    errors = _validate(prior.snapshot or {})
    if errors:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=errors)
    next_revision = deployment.live_revision + 1
    deployment.live_revision = next_revision
    deployment.draft_revision = next_revision
    deployment.live_snapshot = dict(prior.snapshot or {})
    deployment.draft_snapshot = dict(prior.snapshot or {})
    deployment.published_at = datetime.utcnow()
    deployment.published_by = user.id
    session.add(
        DomainDeploymentRevision(
            domain=domain,
            revision=next_revision,
            snapshot=deployment.live_snapshot,
            published_by=user.id,
        )
    )
    await session.commit()
    await activate_domain_channels(
        session, domain=domain, revision=next_revision, snapshot=deployment.live_snapshot or {}
    )
    await session.commit()
    request.app.state.agent_runtime.invalidate_domain(domain)
    return cast(
        "PublishDomainResponse",
        await _response(
            session,
            domain,
            message=f"Restored revision {revision}; it is live for new conversations.",
        ),
    )
