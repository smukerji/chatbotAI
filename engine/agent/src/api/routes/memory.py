"""Read/delete behavioral-memory observations. Scoped by domain (RBAC: a
domain_admin only sees their assigned domains' memory, same pattern as
domain_config.py) and by user_id (the identity behavioral memory is keyed
by — see turn.py's ctx.user_id, which is the authenticated caller's own id
today; there's no separate end-user identity layer yet, so "whose memory"
and "who's asking" are currently the same axis).

A domain_admin may only view/delete their own observations; a super_admin
may view/delete any user's, for support/debugging.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, status

from src.api.deps import CurrentUser  # noqa: TC001 - FastAPI needs this real at runtime
from src.domains.registry import domain_registry
from src.memory.behavioral import (
    add_observation,
    delete_observation,
    list_observations,
    update_observation,
)
from src.models.user import UserRole
from src.schemas.memory import ObservationCreateRequest, ObservationResponse

router = APIRouter(prefix="/domains/{domain}/memory/{user_id}", tags=["memory"])


def _require_scope(domain: str, target_user_id: str, user: CurrentUser) -> None:
    if domain not in domain_registry.names():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown domain {domain!r}; registered: {domain_registry.names()}",
        )
    if not user.can_administer(domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"not authorized for domain {domain!r}",
        )
    if user.role is not UserRole.SUPER_ADMIN and target_user_id != user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="domain_admin may only view their own behavioral memory",
        )


@router.get("", summary="List behavioral-memory observations for a user in a domain")
async def list_user_observations(
    domain: str,
    user_id: str,
    user: CurrentUser,
    http_request: Request,
    limit: int = 50,
) -> list[ObservationResponse]:
    _require_scope(domain, user_id, user)
    store = http_request.app.state.agent_runtime.store
    observations = await list_observations(store, domain=domain, user_id=user_id, limit=limit)
    return [
        ObservationResponse(key=o.key, text=o.text, created_at=o.created_at, tags=o.tags)
        for o in observations
    ]


@router.post("", summary="Seed a behavioral-memory observation for a user in a domain")
async def create_user_observation(
    domain: str,
    user_id: str,
    request: ObservationCreateRequest,
    user: CurrentUser,
    http_request: Request,
) -> ObservationResponse:
    _require_scope(domain, user_id, user)
    store = http_request.app.state.agent_runtime.store
    observation = await add_observation(
        store, domain=domain, user_id=user_id, text=request.text, tags=request.tags
    )
    return ObservationResponse(
        key=observation.key,
        text=observation.text,
        created_at=observation.created_at,
        tags=observation.tags,
    )


@router.delete(
    "/{key}", status_code=status.HTTP_204_NO_CONTENT, summary="Delete one behavioral observation"
)
async def delete_user_observation(
    domain: str, user_id: str, key: str, user: CurrentUser, http_request: Request
) -> None:
    _require_scope(domain, user_id, user)
    store = http_request.app.state.agent_runtime.store
    await delete_observation(store, domain=domain, user_id=user_id, key=key)


@router.put("/{key}", summary="Update text/tags of an existing behavioral observation")
async def update_user_observation(
    domain: str,
    user_id: str,
    key: str,
    request: ObservationCreateRequest,
    user: CurrentUser,
    http_request: Request,
) -> ObservationResponse:
    _require_scope(domain, user_id, user)
    store = http_request.app.state.agent_runtime.store
    try:
        observation = await update_observation(
            store, domain=domain, user_id=user_id, key=key, text=request.text, tags=request.tags
        )
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(err)) from err
    return ObservationResponse(
        key=observation.key,
        text=observation.text,
        created_at=observation.created_at,
        tags=observation.tags,
    )
