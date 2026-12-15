"""Auth dependencies for the Business Owner tier — parallel to, deliberately
not sharing, src/api/deps.py's User-based CurrentUser/require_super_admin.

Reuses the same JWT mechanics (create_access_token/decode_access_token from
core/security.py, which are already entity-agnostic: user_id/email/role
claims) but issues tokens with role="business_owner" and resolves them
against BusinessOwnerAccount, not User. A business-owner token's `role`
claim never matches UserRole.SUPER_ADMIN/DOMAIN_ADMIN, so it cannot pass
require_super_admin even if presented to an internal-admin route — and vice
versa, an admin's token has no business-owner account to resolve to here.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from src.api.deps import SessionDep  # noqa: TC001 — FastAPI resolves Depends() at runtime
from src.core.security import InvalidTokenError, MissingJwtSecretError, decode_access_token
from src.models.business_owner_account import BusinessOwnerAccount

BUSINESS_OWNER_ROLE_CLAIM = "business_owner"

_bearer_scheme = HTTPBearer(auto_error=True)


async def require_business_owner(
    credentials: Annotated[HTTPAuthorizationCredentials, Depends(_bearer_scheme)],
    session: SessionDep,
) -> BusinessOwnerAccount:
    try:
        payload = decode_access_token(credentials.credentials)
    except (InvalidTokenError, MissingJwtSecretError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    if payload.role != BUSINESS_OWNER_ROLE_CLAIM:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="business owner account required",
        )

    account = await session.get(BusinessOwnerAccount, payload.user_id)
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="account not found",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return account


CurrentBusinessOwner = Annotated[BusinessOwnerAccount, Depends(require_business_owner)]
