"""Early channel-schema diagnostics for existing Harness databases."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

if TYPE_CHECKING:
    from typing import Any


_REQUIRED_COLUMNS = {
    "channel_connections": {"draft_enabled", "enabled", "live_revision"},
    "channel_conversations": {"active_revision"},
}


async def require_current_channel_schema(connection: Any) -> None:
    """Give operators one migration instruction before a channel worker fails later."""
    missing: list[str] = []
    for table, columns in _REQUIRED_COLUMNS.items():
        existing = await _column_names(connection, table)
        missing.extend(f"{table}.{column}" for column in columns - existing)
    if missing:
        joined = ", ".join(sorted(missing))
        raise RuntimeError(
            f"Channel schema is out of date ({joined}). "
            "Run `cd apps/agent-harness && alembic upgrade head` before starting Harness."
        )


async def _column_names(connection: Any, table: str) -> set[str]:
    try:
        if connection.dialect.name == "sqlite":
            rows = (await connection.execute(text(f"PRAGMA table_info({table})"))).all()
            return {str(row[1]) for row in rows}
        rows = (
            await connection.execute(
                text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = current_schema() AND table_name = :table"
                ),
                {"table": table},
            )
        ).all()
        return {str(row[0]) for row in rows}
    except SQLAlchemyError:
        return set()
