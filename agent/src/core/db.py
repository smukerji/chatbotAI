"""Async SQLAlchemy engine and session plumbing — same pattern as
apps/api/src/core/db.py. The engine is created lazily so importing the app
never opens a connection; Postgres is only touched when a session is
actually used (first auth/user-management request).
"""

from __future__ import annotations

from functools import lru_cache
from typing import TYPE_CHECKING

from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from src.core.config import get_database_settings

if TYPE_CHECKING:
    from collections.abc import AsyncIterator


@lru_cache
def get_engine() -> AsyncEngine:
    cfg = get_database_settings()
    return create_async_engine(cfg.URL, echo=cfg.ECHO, pool_pre_ping=True)


@lru_cache
def get_sessionmaker() -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(get_engine(), expire_on_commit=False)


def reset_db_caches() -> None:
    get_engine.cache_clear()
    get_sessionmaker.cache_clear()


async def dispose_engine() -> None:
    if get_engine.cache_info().currsize == 0:
        return
    await get_engine().dispose()


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency — one session per request, closed automatically."""
    async with get_sessionmaker()() as session:
        yield session
