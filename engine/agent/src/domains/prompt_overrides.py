"""Fetch a domain's SubagentPromptOverride rows (src/models/domain_config.py)
as a plain {subagent_name: system_prompt} dict — the shape
ConfigDomainPlugin.ensure_ready's prompt_overrides param expects.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import select

from src.models.domain_config import SubagentPromptOverride

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


async def build_prompt_overrides(session: AsyncSession, *, domain: str) -> dict[str, str]:
    result = await session.execute(
        select(SubagentPromptOverride).where(SubagentPromptOverride.domain == domain)
    )
    return {row.subagent_name: row.system_prompt for row in result.scalars().all()}
