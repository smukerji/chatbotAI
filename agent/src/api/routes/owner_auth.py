"""Register/login for Business Owner accounts — parallel to routes/auth.py's
internal-admin login, deliberately a separate router/model (see
src/models/business_owner_account.py and src/api/owner_deps.py for why).
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from sqlalchemy import select

from src.api.deps import SessionDep  # noqa: TC001 — FastAPI resolves Depends() at runtime
from src.api.owner_deps import BUSINESS_OWNER_ROLE_CLAIM, CurrentBusinessOwner
from src.core.security import TokenPayload, create_access_token, hash_password, verify_password
from src.models.business_owner_account import BusinessOwnerAccount
from src.schemas.owner_auth import (
    OwnerAccountResponse,
    OwnerLoginRequest,
    OwnerRegisterRequest,
    OwnerTokenResponse,
)

router = APIRouter(prefix="/owner-auth", tags=["owner-auth"])


def _to_response(account: BusinessOwnerAccount) -> OwnerAccountResponse:
    return OwnerAccountResponse(
        id=account.id,
        email=account.email,
        business_name=account.business_name,
        domain_ids=list(account.domain_ids or []),
    )


@router.post("/register", summary="Create a Business Owner account")
async def register(request: OwnerRegisterRequest, session: SessionDep) -> OwnerTokenResponse:
    existing = (
        await session.execute(
            select(BusinessOwnerAccount).where(BusinessOwnerAccount.email == request.email)
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="an account with that email already exists"
        )

    account = BusinessOwnerAccount(
        email=request.email,
        password_hash=hash_password(request.password),
        business_name=request.business_name,
        domain_ids=[],
    )
    session.add(account)
    await session.commit()
    await session.refresh(account)

    token = create_access_token(
        TokenPayload(user_id=account.id, email=account.email, role=BUSINESS_OWNER_ROLE_CLAIM)
    )
    return OwnerTokenResponse(access_token=token)


@router.post("/login", summary="Log in as a Business Owner")
async def login(request: OwnerLoginRequest, session: SessionDep) -> OwnerTokenResponse:
    account = (
        await session.execute(
            select(BusinessOwnerAccount).where(BusinessOwnerAccount.email == request.email)
        )
    ).scalar_one_or_none()
    if account is None or not verify_password(request.password, account.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid credentials")

    token = create_access_token(
        TokenPayload(user_id=account.id, email=account.email, role=BUSINESS_OWNER_ROLE_CLAIM)
    )
    return OwnerTokenResponse(access_token=token)


@router.get("/me", summary="The currently authenticated Business Owner")
async def me(account: CurrentBusinessOwner) -> OwnerAccountResponse:
    return _to_response(account)
