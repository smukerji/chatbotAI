"""Invite-gated public-agent metadata, guest sessions, and chat routes."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Cookie, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from src.api.chat.service import handle_domain_chat
from src.api.deps import SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.api.public_agents.common import require_public_agent
from src.connectors.dynamic_tools import reset_public_tool_policy, set_public_tool_policy
from src.core.config import Environment, get_app_settings
from src.core.security import (
    InvalidTokenError,
    PublicGuestToken,
    create_public_guest_token,
    decode_public_guest_token,
    verify_public_secret,
)
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
from src.models.public_agent import PublicAgent, PublicAgentInvite, PublicGuestSession
from src.schemas.public_agent import (
    PublicAccessRequest,
    PublicAccessResponse,
    PublicAgentResponse,
    PublicChatRequest,
)

router = APIRouter()
GUEST_COOKIE = "harness_public_guest"
GUEST_SESSION_TTL = timedelta(hours=8)


@router.get("/{public_id}", response_model=PublicAgentResponse)
async def get_public_agent_metadata(public_id: str, session: SessionDep) -> PublicAgentResponse:
    row = await require_public_agent(public_id, session)
    # The public UI needs branding/readiness, not its private tool policy.
    return PublicAgentResponse(
        public_id=row.public_id,
        domain="",
        slug=row.slug,
        enabled=True,
        live_revision=row.live_revision,
        execution_mode=row.execution_mode,
        capability_policy={"mode": "approved_read", "allowed_tools": [], "mutation_tools": []},
        presentation_profile=row.live_presentation_profile or {},
        deployment_ready=True,
    )


@router.post("/{public_id}/access", response_model=PublicAccessResponse)
async def exchange_public_access(
    public_id: str, body: PublicAccessRequest, response: Response, session: SessionDep
) -> PublicAccessResponse:
    agent = await require_public_agent(public_id, session)
    if not verify_public_secret(body.password, agent.password_hash):
        raise HTTPException(status_code=401, detail="invalid invite code or password")
    invite = await _active_invite(agent, body.invite_code, session)
    guest = await _create_guest_session(agent, invite, session)
    _set_guest_cookie(response, agent, invite, guest)
    return PublicAccessResponse(public_id=public_id, session_expires_at=guest.expires_at)


@router.post("/{public_id}/access/logout", status_code=204)
async def end_public_access(public_id: str, response: Response) -> Response:
    """Clear the invite-scoped browser session without exposing its contents."""
    del public_id
    response.delete_cookie(
        GUEST_COOKIE,
        httponly=True,
        secure=get_app_settings().ENVIRONMENT is Environment.PRODUCTION,
        samesite="lax",
        path="/",
    )
    return response


@router.get("/{public_id}/sessions/{session_id}/messages")
async def public_session_history(
    public_id: str,
    session_id: str,
    session: SessionDep,
    guest_token: Annotated[str | None, Cookie(alias=GUEST_COOKIE)] = None,
) -> list[dict[str, object]]:
    """Return only the current invite-scoped guest's own persisted thread."""
    agent, guest, invite = await guest_for_agent(public_id, session, guest_token)
    identity = guest_identity(agent, invite, guest)
    tracked = await session.get(ChatSession, session_id)
    if tracked is None or tracked.user_id != identity or tracked.domain != agent.domain:
        raise HTTPException(status_code=404, detail="session not found")
    result = await session.execute(
        select(ChatMessage)
        .where(ChatMessage.session_id == session_id)
        .order_by(ChatMessage.created_at.asc())
    )
    return [
        {
            "id": message.id,
            "role": message.role,
            "text": message.text,
            "timestamp": message.created_at.isoformat(),
            "executionPlan": message.execution_plan,
        }
        for message in result.scalars()
    ]


@router.post("/{public_id}/chat", response_model=None)
async def public_chat(
    public_id: str,
    body: PublicChatRequest,
    http_request: Request,
    session: SessionDep,
    guest_token: Annotated[str | None, Cookie(alias=GUEST_COOKIE)] = None,
) -> StreamingResponse:
    agent, guest, invite = await guest_for_agent(public_id, session, guest_token)
    identity = guest_identity(agent, invite, guest)
    await _require_owned_session(body.session_id, identity, agent, session)
    body.domain = agent.domain
    body.user_id = identity
    policy_token = set_public_tool_policy(agent.capability_policy or {})
    try:
        result = await handle_domain_chat(
            body, http_request, PublicDomainUser(identity, agent.domain), session
        )
    finally:
        reset_public_tool_policy(policy_token)
    if not isinstance(result, StreamingResponse):
        raise HTTPException(status_code=400, detail="public chat requires streaming")
    return result


async def guest_for_agent(
    public_id: str, session: SessionDep, guest_token: str | None
) -> tuple[PublicAgent, PublicGuestSession, PublicAgentInvite]:
    if not guest_token:
        raise HTTPException(status_code=401, detail="public access is required")
    try:
        token = decode_public_guest_token(guest_token)
    except InvalidTokenError as exc:
        raise HTTPException(status_code=401, detail="public access has expired") from exc
    agent = await require_public_agent(public_id, session)
    if token.public_agent_id != agent.id:
        raise HTTPException(status_code=401, detail="public access does not match this agent")
    guest = await session.get(PublicGuestSession, token.guest_session_id)
    invite = await session.get(PublicAgentInvite, token.invite_id)
    now = datetime.now(UTC)
    if (
        guest is None
        or invite is None
        or guest.revoked
        or invite.revoked
        or guest.public_agent_id != agent.id
        or guest.invite_id != invite.id
        or guest.expires_at <= now
    ):
        raise HTTPException(status_code=401, detail="public access has expired or been revoked")
    return agent, guest, invite


class PublicDomainUser:
    def __init__(self, user_id: str, domain: str) -> None:
        self.id = user_id
        self._domain = domain

    def can_administer(self, domain: str) -> bool:
        return domain == self._domain


def guest_identity(agent: PublicAgent, invite: PublicAgentInvite, guest: PublicGuestSession) -> str:
    return f"public:{agent.public_id}:{invite.id}:{guest.id}"


async def _active_invite(
    agent: PublicAgent, invite_code: str, session: SessionDep
) -> PublicAgentInvite:
    invites = (
        await session.execute(
            select(PublicAgentInvite).where(PublicAgentInvite.public_agent_id == agent.id)
        )
    ).scalars()
    invite = next(
        (item for item in invites if verify_public_secret(invite_code, item.code_hash)), None
    )
    now = datetime.now(UTC)
    if invite is None or invite.revoked or (invite.expires_at and invite.expires_at <= now):
        raise HTTPException(status_code=401, detail="invalid invite code or password")
    if invite.max_uses is not None and invite.use_count >= invite.max_uses:
        raise HTTPException(status_code=401, detail="invite is no longer available")
    return invite


async def _create_guest_session(
    agent: PublicAgent, invite: PublicAgentInvite, session: SessionDep
) -> PublicGuestSession:
    guest = PublicGuestSession(
        public_agent_id=agent.id,
        invite_id=invite.id,
        expires_at=datetime.now(UTC) + GUEST_SESSION_TTL,
    )
    invite.use_count += 1
    session.add(guest)
    await session.commit()
    return guest


def _set_guest_cookie(
    response: Response,
    agent: PublicAgent,
    invite: PublicAgentInvite,
    guest: PublicGuestSession,
) -> None:
    token = create_public_guest_token(
        PublicGuestToken(public_agent_id=agent.id, invite_id=invite.id, guest_session_id=guest.id),
        expires_at=guest.expires_at,
    )
    response.set_cookie(
        GUEST_COOKIE,
        token,
        max_age=int(GUEST_SESSION_TTL.total_seconds()),
        httponly=True,
        secure=get_app_settings().ENVIRONMENT is Environment.PRODUCTION,
        samesite="lax",
        path="/",
    )


async def _require_owned_session(
    session_id: str | None, identity: str, agent: PublicAgent, session: SessionDep
) -> None:
    if not session_id:
        return
    tracked = await session.get(ChatSession, session_id)
    if tracked is None or tracked.user_id != identity or tracked.domain != agent.domain:
        raise HTTPException(status_code=404, detail="session not found")
