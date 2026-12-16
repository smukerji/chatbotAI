"""Shared public-agent authorization and response helpers."""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import select

from src.models.public_agent import PublicAgent, PublicAgentInvite
from src.schemas.public_agent import PublicAgentResponse, PublicInviteResponse

if TYPE_CHECKING:
    from src.api.deps import CurrentUser, SessionDep


def public_agent_response(row: PublicAgent) -> PublicAgentResponse:
    return PublicAgentResponse(
        public_id=row.public_id,
        domain=row.domain,
        slug=row.slug,
        enabled=row.enabled,
        live_revision=row.live_revision,
        execution_mode=row.execution_mode,
        capability_policy=row.capability_policy or {},
        presentation_profile=row.presentation_profile or {},
        deployment_ready=bool(row.enabled and row.password_hash),
    )


def public_invite_response(row: PublicAgentInvite) -> PublicInviteResponse:
    return PublicInviteResponse(
        id=row.id,
        label=row.label,
        revoked=row.revoked,
        max_uses=row.max_uses,
        use_count=row.use_count,
        expires_at=row.expires_at,
        created_at=row.created_at,
    )


async def require_admin_public_agent(
    domain: str, user: CurrentUser, session: SessionDep
) -> PublicAgent | None:
    if not user.can_administer(domain):
        raise HTTPException(status_code=403, detail="not authorized for this domain")
    return (
        await session.execute(select(PublicAgent).where(PublicAgent.domain == domain))
    ).scalar_one_or_none()


async def require_public_agent(
    public_id: str, session: SessionDep, *, enabled: bool = True
) -> PublicAgent:
    row = (
        await session.execute(select(PublicAgent).where(PublicAgent.public_id == public_id))
    ).scalar_one_or_none()
    if row is None or (enabled and not row.enabled):
        raise HTTPException(status_code=404, detail="public agent not found")
    return row
