"""Write helper for DomainConfigAudit (src/models/domain_config.py) — every
mutating domain-config route calls this once, right before commit, so the
audit trail can never drift from what the route actually did.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from src.models.domain_config import DomainConfigAudit

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


def _dump(value: Any) -> dict[str, Any] | None:
    """Pydantic models / SQLAlchemy rows -> plain JSON-able dict, or None for
    a delete's `after` / a create's `before`."""
    if value is None:
        return None
    if hasattr(value, "model_dump"):
        dumped: dict[str, Any] = value.model_dump(mode="json")
        return dumped
    return dict(value)


async def record_config_audit(
    session: AsyncSession,
    *,
    domain: str,
    resource_type: str,
    resource_id: str = "",
    action: str,
    before: Any = None,
    after: Any = None,
    user_id: str,
) -> None:
    session.add(
        DomainConfigAudit(
            domain=domain,
            resource_type=resource_type,
            resource_id=resource_id,
            action=action,
            before=_dump(before),
            after=_dump(after),
            user_id=user_id,
        )
    )
