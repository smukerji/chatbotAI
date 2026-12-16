"""User accounts for the harness's own auth — separate from apps/api's
Doctor model. A harness user logs in to manage domains/agents (config,
skills, rules), not to use the clinic chat product itself.

Two roles:
  - super_admin: full access — can create/manage users, assign domain-admins,
    manage every domain's config.
  - domain_admin: scoped to the domain(s) listed in assigned_domains; can
    manage config/skills/rules for those domains only, not create users.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import StrEnum

from sqlalchemy import ARRAY, Boolean, DateTime, Enum, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class UserRole(StrEnum):
    SUPER_ADMIN = "super_admin"
    DOMAIN_ADMIN = "domain_admin"


class User(Base):
    __tablename__ = "harness_users"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    email: Mapped[str] = mapped_column(String, unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String)
    role: Mapped[UserRole] = mapped_column(
        Enum(
            UserRole,
            native_enum=False,
            length=32,
            values_callable=lambda enum_cls: [member.value for member in enum_cls],
        ),
        default=UserRole.DOMAIN_ADMIN,
    )
    assigned_domains: Mapped[list[str]] = mapped_column(ARRAY(String), default=list)
    """Domain names (config/domains/<name>.yaml's `name`) this user
    administers. Ignored for super_admin (implicitly all domains)."""
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    def can_administer(self, domain: str) -> bool:
        return self.role is UserRole.SUPER_ADMIN or domain in self.assigned_domains

    def can_administer_all(self) -> bool:
        """Lets list routes skip per-row filtering entirely for a super_admin,
        instead of calling can_administer() once per row for no reason."""
        return self.role is UserRole.SUPER_ADMIN
