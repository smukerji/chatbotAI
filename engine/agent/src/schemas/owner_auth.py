"""Request/response shapes for Business Owner registration/login — parallel
to schemas/auth.py's internal-admin login, deliberately separate types since
BusinessOwnerAccount is a different model from User."""

from __future__ import annotations

from pydantic import BaseModel, EmailStr, Field


class OwnerRegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8)
    business_name: str = Field(default="", max_length=200)


class OwnerLoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1)


class OwnerTokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"


class OwnerAccountResponse(BaseModel):
    id: str
    email: str
    business_name: str
    domain_ids: list[str]
