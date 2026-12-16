"""Super-admin-only user management: create a domain-admin by email
(generating their password), list users, and reassign a domain-admin's
domains. All routes require require_super_admin — a domain_admin cannot
create or manage other users, only their own assigned domains' config
(see the domain/agent CRUD API, a later phase).
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select

from src.api.deps import SessionDep, get_user_by_email, require_super_admin
from src.core.security import generate_password, hash_password
from src.domains.registry import domain_registry
from src.models.user import User, UserRole
from src.schemas.admin_users import (
    AssignDomainsRequest,
    CreateDomainAdminRequest,
    CreatedUserResponse,
    RegeneratedPasswordResponse,
    UserListItem,
)

router = APIRouter(
    prefix="/admin/users", tags=["admin-users"], dependencies=[Depends(require_super_admin)]
)


def _validate_known_domains(domains: list[str]) -> None:
    known = set(domain_registry.names())
    unknown = [d for d in domains if d not in known]
    if unknown:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unknown domain(s): {unknown}; registered: {sorted(known)}",
        )


@router.post("", summary="Create a domain-admin user, generating their password")
async def create_domain_admin(
    request: CreateDomainAdminRequest,
    session: SessionDep,
) -> CreatedUserResponse:
    _validate_known_domains(request.domains)

    existing = await get_user_by_email(session, request.email)
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a user with email {request.email!r} already exists",
        )

    password = generate_password()
    user = User(
        email=request.email,
        password_hash=hash_password(password),
        role=UserRole.DOMAIN_ADMIN,
        assigned_domains=request.domains,
    )
    session.add(user)
    await session.commit()
    await session.refresh(user)

    return CreatedUserResponse(
        id=user.id,
        email=user.email,
        role=user.role.value,
        assigned_domains=user.assigned_domains,
        generated_password=password,
    )


@router.get("", summary="List all harness users")
async def list_users(session: SessionDep) -> list[UserListItem]:
    result = await session.execute(select(User).order_by(User.email))
    users = result.scalars().all()
    return [
        UserListItem(
            id=u.id,
            email=u.email,
            role=u.role.value,
            assigned_domains=u.assigned_domains,
            is_active=u.is_active,
        )
        for u in users
    ]


@router.put("/{user_id}/domains", summary="Reassign a domain-admin's domains")
async def assign_domains(
    user_id: str,
    request: AssignDomainsRequest,
    session: SessionDep,
) -> UserListItem:
    _validate_known_domains(request.domains)

    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="user not found")
    if user.role is not UserRole.DOMAIN_ADMIN:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="domain assignment only applies to domain_admin users",
        )

    user.assigned_domains = request.domains
    await session.commit()
    await session.refresh(user)

    return UserListItem(
        id=user.id,
        email=user.email,
        role=user.role.value,
        assigned_domains=user.assigned_domains,
        is_active=user.is_active,
    )


@router.post(
    "/{user_id}/regenerate-password",
    summary="Generate a new password for a user (shown once)",
)
async def regenerate_user_password(
    user_id: str,
    session: SessionDep,
) -> RegeneratedPasswordResponse:
    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="user not found")

    password = generate_password()
    user.password_hash = hash_password(password)
    await session.commit()
    await session.refresh(user)

    return RegeneratedPasswordResponse(
        id=user.id,
        email=user.email,
        generated_password=password,
    )
