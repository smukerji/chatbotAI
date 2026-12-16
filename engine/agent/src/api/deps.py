"""FastAPI auth dependencies — real JWT-based auth (bearer token), not a
trust-the-caller-supplied-id pattern. `require_user` verifies the token and
loads the current User row; `require_super_admin`/`require_domain_admin`
layer role/scope checks on top.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Annotated

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.core.db import get_session
from src.core.security import InvalidTokenError, MissingJwtSecretError, decode_access_token
from src.models.user import User, UserRole

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

_bearer_scheme = HTTPBearer(auto_error=True)

# AsyncSession must be a real (non-TYPE_CHECKING) import: FastAPI inspects
# Annotated[AsyncSession, Depends(...)] at runtime to decide this is an
# injected dependency, not a query param — a TYPE_CHECKING-only import here
# makes AsyncSession unresolvable at runtime and FastAPI silently treats the
# parameter as a required query field instead (a real bug caught via a live
# 422 in testing, not a style preference).
SessionDep = Annotated[AsyncSession, Depends(get_session)]


async def require_user(
    credentials: Annotated[HTTPAuthorizationCredentials, Depends(_bearer_scheme)],
    session: SessionDep,
) -> User:
    try:
        payload = decode_access_token(credentials.credentials)
    except (InvalidTokenError, MissingJwtSecretError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    # Business Owner tokens are signed with the same key; never let one stand in for
    # a platform user, even if an id ever collided.
    if payload.role == "business_owner":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="platform user account required"
        )
    user = await session.get(User, payload.user_id)
    if user is None or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="user not found or inactive",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


# Same rationale as SessionDep: User must already be a real (non-TYPE_CHECKING)
# import in any module that types a route param as Annotated[User, Depends(...)]
# — this alias exists so route modules (auth.py, admin_users.py) can depend on
# the current user without needing their own real `from src.models.user import
# User` just to satisfy FastAPI's runtime type inspection.
CurrentUser = Annotated[User, Depends(require_user)]


async def require_super_admin(user: CurrentUser) -> User:
    if user.role is not UserRole.SUPER_ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="super_admin role required"
        )
    return user


def require_domain_admin(domain: str) -> Callable[..., Awaitable[User]]:
    """Returns a dependency scoped to one domain — use as
    `Depends(require_domain_admin("support"))` for a fixed-domain route, or
    call it per-request with a path param's value when the domain is
    dynamic (see admin_users.py for the latter)."""

    async def _check(user: CurrentUser) -> User:
        if not user.can_administer(domain):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"not authorized for domain {domain!r}",
            )
        return user

    return _check


async def get_user_by_email(session: AsyncSession, email: str) -> User | None:
    """Takes a plain AsyncSession, not SessionDep — called directly from
    route bodies (already holding a session via their own SessionDep
    parameter), not used as a FastAPI dependency itself."""
    result = await session.execute(select(User).where(User.email == email))
    return result.scalar_one_or_none()
