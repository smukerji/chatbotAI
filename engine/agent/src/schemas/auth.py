from __future__ import annotations

from pydantic import BaseModel, EmailStr, Field


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"


class UserResponse(BaseModel):
    id: str
    email: str
    role: str
    assigned_domains: list[str]
    is_active: bool


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1)
    new_password: str = Field(min_length=8, max_length=128)


class RegenerateOwnPasswordRequest(BaseModel):
    current_password: str = Field(min_length=1)


class GeneratedPasswordResponse(BaseModel):
    generated_password: str
    """Shown exactly once — only the bcrypt hash is stored afterward."""
