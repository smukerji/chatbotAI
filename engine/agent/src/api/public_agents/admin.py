"""Authenticated public-agent deployment and invitation management."""

from __future__ import annotations

import secrets

from fastapi import APIRouter, HTTPException
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.api.public_agents.common import (
    public_agent_response,
    public_invite_response,
    require_admin_public_agent,
)
from src.core.security import hash_public_secret
from src.domains.deployment import deployment_status
from src.domains.public_agent_template_seed import PUBLIC_AGENT_TEMPLATE_SEEDS
from src.models.domain_catalog_connection import DomainCatalogConnection
from src.models.public_agent import PublicAgent, PublicAgentInvite
from src.schemas.public_agent import (
    CreatedPublicInviteResponse,
    CreatePublicInviteRequest,
    DeployPublicAgentRequest,
    PublicAgentResponse,
    PublicAgentTemplateResponse,
    PublicAgentUpsertRequest,
    PublicInviteResponse,
)

router = APIRouter()


@router.get("/templates", response_model=list[PublicAgentTemplateResponse])
async def list_public_agent_templates(user: CurrentUser) -> list[PublicAgentTemplateResponse]:
    """Curated, safe visual templates available to every Harness admin."""
    del user
    return [PublicAgentTemplateResponse(**item) for item in PUBLIC_AGENT_TEMPLATE_SEEDS]


@router.get("/domains/{domain}", response_model=PublicAgentResponse | None)
async def get_public_agent(
    domain: str, user: CurrentUser, session: SessionDep
) -> PublicAgentResponse | None:
    row = await require_admin_public_agent(domain, user, session)
    return public_agent_response(row) if row is not None else None


@router.put("/domains/{domain}", response_model=PublicAgentResponse)
async def upsert_public_agent(
    domain: str, body: PublicAgentUpsertRequest, user: CurrentUser, session: SessionDep
) -> PublicAgentResponse:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        row = PublicAgent(domain=domain, created_by=user.id)
        session.add(row)
    _apply_public_agent_settings(row, body)
    if row.enabled and not row.password_hash:
        raise HTTPException(
            status_code=422, detail="set a public-agent password before enabling access"
        )
    deployment, _ = await deployment_status(session, domain)
    row.live_revision = deployment.live_revision
    await session.commit()
    await session.refresh(row)
    return public_agent_response(row)


@router.get("/domains/{domain}/deployment-readiness", response_model=PublicAgentResponse | None)
async def public_deployment_readiness(
    domain: str, user: CurrentUser, session: SessionDep
) -> PublicAgentResponse | None:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        return None
    response = public_agent_response(row)
    response.readiness_issues = await deployment_issues(session, domain, row)
    response.deployment_ready = not response.readiness_issues
    return response


@router.post("/domains/{domain}/deploy", response_model=PublicAgentResponse)
async def deploy_public_agent(
    domain: str, body: DeployPublicAgentRequest, user: CurrentUser, session: SessionDep
) -> PublicAgentResponse:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        row = PublicAgent(domain=domain, created_by=user.id)
        session.add(row)
    _apply_public_agent_settings(row, body)
    issues = await deployment_issues(session, domain, row)
    if issues:
        raise HTTPException(status_code=409, detail=issues)
    deployment, _ = await deployment_status(session, domain)
    row.live_revision = deployment.live_revision
    row.live_presentation_profile = dict(row.presentation_profile)
    row.enabled = True
    await session.commit()
    await session.refresh(row)
    response = public_agent_response(row)
    response.deployment_ready = True
    return response


@router.get("/domains/{domain}/invites", response_model=list[PublicInviteResponse])
async def list_invites(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[PublicInviteResponse]:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        return []
    result = await session.execute(
        select(PublicAgentInvite)
        .where(PublicAgentInvite.public_agent_id == row.id)
        .order_by(PublicAgentInvite.created_at.desc())
    )
    return [public_invite_response(invite) for invite in result.scalars()]


@router.post(
    "/domains/{domain}/invites", response_model=CreatedPublicInviteResponse, status_code=201
)
async def create_invite(
    domain: str, body: CreatePublicInviteRequest, user: CurrentUser, session: SessionDep
) -> CreatedPublicInviteResponse:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        raise HTTPException(status_code=409, detail="enable public access before creating invites")
    code = secrets.token_urlsafe(18)
    invite = PublicAgentInvite(
        public_agent_id=row.id,
        code_hash=hash_public_secret(code),
        label=body.label.strip(),
        expires_at=body.expires_at,
        max_uses=body.max_uses,
        created_by=user.id,
    )
    session.add(invite)
    await session.commit()
    await session.refresh(invite)
    return CreatedPublicInviteResponse(**public_invite_response(invite).model_dump(), code=code)


@router.post("/domains/{domain}/invites/{invite_id}/revoke", response_model=PublicInviteResponse)
async def revoke_invite(
    domain: str, invite_id: str, user: CurrentUser, session: SessionDep
) -> PublicInviteResponse:
    row = await require_admin_public_agent(domain, user, session)
    if row is None:
        raise HTTPException(status_code=404, detail="public agent not found")
    invite = await session.get(PublicAgentInvite, invite_id)
    if invite is None or invite.public_agent_id != row.id:
        raise HTTPException(status_code=404, detail="invite not found")
    invite.revoked = True
    await session.commit()
    return public_invite_response(invite)


def _apply_public_agent_settings(
    row: PublicAgent, body: PublicAgentUpsertRequest | DeployPublicAgentRequest
) -> None:
    row.slug = body.slug.strip()
    row.capability_policy = body.capability_policy.model_dump()
    row.presentation_profile = body.presentation_profile.model_dump()
    if body.password:
        row.password_hash = hash_public_secret(body.password)


async def deployment_issues(session: SessionDep, domain: str, row: PublicAgent | None) -> list[str]:
    deployment, changed = await deployment_status(session, domain)
    issues: list[str] = []
    if changed or deployment.draft_snapshot != deployment.live_snapshot:
        issues.append("Publish the current domain draft before deploying.")
    if row is not None and not row.password_hash:
        issues.append("Set a public shared password before deploying.")
    connections = (
        (
            await session.execute(
                select(DomainCatalogConnection).where(
                    DomainCatalogConnection.domain == domain,
                    DomainCatalogConnection.enabled.is_(True),
                )
            )
        )
        .scalars()
        .all()
    )
    pending = [
        connection.connection_name or connection.catalog_entry_id
        for connection in connections
        if connection.status != "connected"
    ]
    if pending:
        issues.append(f"Verify and reconnect: {', '.join(pending)}.")
    return issues
