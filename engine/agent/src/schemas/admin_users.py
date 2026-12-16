from __future__ import annotations

from pydantic import BaseModel, EmailStr, Field


class CreateDomainAdminRequest(BaseModel):
    email: EmailStr
    domains: list[str] = Field(min_length=1)
    """Domain names (config/domains/<name>.yaml's `name`) this user will
    administer. At least one required — a domain_admin with no domains can't
    do anything, so an empty list is a config mistake, not a valid state."""


class CreatedUserResponse(BaseModel):
    id: str
    email: str
    role: str
    assigned_domains: list[str]
    generated_password: str
    """Shown exactly once, here, at creation time — never retrievable again
    (only the bcrypt hash persists). The caller (super-admin) is responsible
    for relaying this to the new domain-admin out of band."""


class UserListItem(BaseModel):
    id: str
    email: str
    role: str
    assigned_domains: list[str]
    is_active: bool


class AssignDomainsRequest(BaseModel):
    domains: list[str] = Field(min_length=1)


class RegeneratedPasswordResponse(BaseModel):
    id: str
    email: str
    generated_password: str
    """Shown exactly once — only the bcrypt hash persists afterward."""
