"""Login and current-user routes for the harness's own user auth."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status

from src.api.deps import CurrentUser, SessionDep, get_user_by_email
from src.core.security import (
    TokenPayload,
    create_access_token,
    generate_password,
    hash_password,
    verify_password,
)
from src.schemas.auth import (
    ChangePasswordRequest,
    GeneratedPasswordResponse,
    LoginRequest,
    RegenerateOwnPasswordRequest,
    TokenResponse,
    UserResponse,
)

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/login", summary="Log in with email + password, get a JWT")
async def login(request: LoginRequest, session: SessionDep) -> TokenResponse:
    user = await get_user_by_email(session, request.email)
    if (
        user is None
        or not user.is_active
        or not verify_password(request.password, user.password_hash)
    ):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid credentials")

    token = create_access_token(
        TokenPayload(user_id=user.id, email=user.email, role=user.role.value)
    )
    return TokenResponse(access_token=token)


@router.get("/me", summary="The currently authenticated user")
async def me(user: CurrentUser) -> UserResponse:
    return UserResponse(
        id=user.id,
        email=user.email,
        role=user.role.value,
        assigned_domains=user.assigned_domains,
        is_active=user.is_active,
    )


@router.post("/change-password", summary="Change the current user's password")
async def change_password(
    request: ChangePasswordRequest,
    user: CurrentUser,
    session: SessionDep,
) -> dict[str, str]:
    if not verify_password(request.current_password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="current password is incorrect"
        )
    if request.current_password == request.new_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="new password must be different from the current password",
        )

    user.password_hash = hash_password(request.new_password)
    await session.commit()
    return {"status": "ok"}


@router.post(
    "/regenerate-password",
    summary="Replace the current user's password with a newly generated one",
)
async def regenerate_own_password(
    request: RegenerateOwnPasswordRequest,
    user: CurrentUser,
    session: SessionDep,
) -> GeneratedPasswordResponse:
    if not verify_password(request.current_password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="current password is incorrect"
        )

    password = generate_password()
    user.password_hash = hash_password(password)
    await session.commit()
    return GeneratedPasswordResponse(generated_password=password)
