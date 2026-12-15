"""Business Owner accounts — deliberately NOT the internal harness User model
(src/models/user.py). Platform team's User/UserRole is a role-based-access
system for internal admin staff (super_admin/domain_admin scoped by
assigned_domains); a Business Owner is a different kind of actor entirely —
they authenticate, then see exactly the one (or few) Domain(s) their account
is tied to, with no role/permission system to speak of. Reusing User would
import unneeded RBAC complexity into a single-tenant-per-account consumer
path. See docs/agent-harness-architecture.md and the provisioning-redesign
plan for the full two-tier rationale.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import ARRAY, DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from src.models.base import Base


class BusinessOwnerAccount(Base):
    __tablename__ = "business_owner_accounts"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    email: Mapped[str] = mapped_column(String, unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String)
    business_name: Mapped[str] = mapped_column(String, default="")
    domain_ids: Mapped[list[str]] = mapped_column(ARRAY(String), default=list)
    """Domain.id values this account manages — typically length 1. Not domain
    *names*, unlike User.assigned_domains, since a Business Owner's own
    onboarding flow is what creates the Domain row in the first place and can
    hand back the id directly, with no need to resolve through the name-based
    DomainRegistry the internal admin tool uses."""
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
