"""Draft-to-live deployment snapshots for domain agent configuration.

Operational MCP credentials are deliberately not read or stored here.  They
remain immediate connection state; only the connection references and tool
enablement that shape agent behaviour are versioned.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from src.models.channel import ChannelConnection
from src.models.domain_config import (
    DomainCommonAgentConfig,
    DomainDeployment,
    DomainDeploymentRevision,
    DomainGuardrailOverride,
    DomainInlineToolConfig,
    DomainLLMConfigOverride,
    DomainRule,
    DomainSkill,
    SubagentConnectorOverride,
    SubagentEnabledOverride,
    SubagentPromptOverride,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


def _row(row: Any, fields: tuple[str, ...]) -> dict[str, Any]:
    return {field: getattr(row, field) for field in fields}


async def capture_draft_snapshot(session: AsyncSession, domain: str) -> dict[str, Any]:
    """Serialize deployable overlays without IDs, timestamps, or credentials."""

    async def rows(model: Any, fields: tuple[str, ...], order: Any) -> list[dict[str, Any]]:
        result = await session.execute(select(model).where(model.domain == domain).order_by(order))
        return [_row(item, fields) for item in result.scalars().all()]

    llm = (
        await session.execute(
            select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == domain)
        )
    ).scalar_one_or_none()
    guardrails = (
        await session.execute(
            select(DomainGuardrailOverride).where(DomainGuardrailOverride.domain == domain)
        )
    ).scalar_one_or_none()
    common = (
        await session.execute(
            select(DomainCommonAgentConfig).where(DomainCommonAgentConfig.domain == domain)
        )
    ).scalar_one_or_none()
    channels = (
        (
            await session.execute(
                select(ChannelConnection)
                .where(ChannelConnection.domain == domain)
                .order_by(ChannelConnection.created_at)
            )
        )
        .scalars()
        .all()
    )
    return {
        "schema_version": 1,
        "llm": _row(llm, ("model_provider", "model_name", "temperature", "global_system_prompt"))
        if llm
        else None,
        "guardrails": _row(
            guardrails,
            (
                "tool_call_run_limit",
                "tool_call_thread_limit",
                "model_call_run_limit",
                "model_call_thread_limit",
                "pii_types",
            ),
        )
        if guardrails
        else None,
        "common_agent_enabled": common.enabled if common else None,
        "skills": await rows(
            DomainSkill, ("name", "description", "instructions", "enabled"), DomainSkill.name
        ),
        "rules": await rows(
            DomainRule, ("name", "description", "condition", "action", "enabled"), DomainRule.name
        ),
        "subagent_prompts": await rows(
            SubagentPromptOverride,
            ("subagent_name", "system_prompt"),
            SubagentPromptOverride.subagent_name,
        ),
        "subagent_connectors": await rows(
            SubagentConnectorOverride,
            ("subagent_name", "catalog_entry_id", "connection_id"),
            SubagentConnectorOverride.subagent_name,
        ),
        "subagent_enabled": await rows(
            SubagentEnabledOverride,
            ("subagent_name", "enabled"),
            SubagentEnabledOverride.subagent_name,
        ),
        "inline_tools": await rows(
            DomainInlineToolConfig,
            ("tool_name", "enabled", "config"),
            DomainInlineToolConfig.tool_name,
        ),
        # Credentials and webhook health are immediate operational state. The
        # customer-facing behavior is the only channel data promoted at publish.
        "channels": [
            {
                "id": channel.id,
                "provider": channel.provider,
                "display_name": channel.display_name,
                "enabled": channel.draft_enabled,
                "config": channel.draft_config,
            }
            for channel in channels
        ],
    }


async def ensure_deployment(session: AsyncSession, domain: str) -> DomainDeployment:
    deployment = await session.get(DomainDeployment, domain)
    if deployment is not None:
        return deployment
    snapshot = await capture_draft_snapshot(session, domain)
    deployment = DomainDeployment(
        domain=domain,
        draft_revision=1,
        live_revision=1,
        draft_snapshot=snapshot,
        live_snapshot=snapshot,
    )
    session.add(deployment)
    await session.flush()
    session.add(DomainDeploymentRevision(domain=domain, revision=1, snapshot=snapshot))
    return deployment


async def refresh_draft_state(session: AsyncSession, deployment: DomainDeployment) -> bool:
    snapshot = await capture_draft_snapshot(session, deployment.domain)
    changed = snapshot != (deployment.draft_snapshot or {})
    if changed:
        deployment.draft_snapshot = snapshot
        deployment.draft_revision = max(deployment.live_revision + 1, deployment.draft_revision + 1)
    return changed


async def deployment_status(session: AsyncSession, domain: str) -> tuple[DomainDeployment, bool]:
    deployment = await ensure_deployment(session, domain)
    changed = await refresh_draft_state(session, deployment)
    return deployment, changed


def live_config(snapshot: dict[str, Any] | None) -> dict[str, Any]:
    """Return an empty but well-shaped snapshot for legacy/no-config domains."""
    return snapshot or {"schema_version": 1}
