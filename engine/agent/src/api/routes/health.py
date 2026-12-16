from __future__ import annotations

from importlib.metadata import PackageNotFoundError, version
from typing import Any

from fastapi import APIRouter, Request, Response, status
from sqlalchemy import text

from src.api.deps import SessionDep  # noqa: TC001 — FastAPI resolves Depends() at runtime
from src.core.config import get_app_settings
from src.schemas.health import HealthResponse, ReadinessCheck, ReadinessResponse

router = APIRouter(prefix="/health", tags=["health"])


@router.get("", summary="Liveness check")
async def get_health() -> HealthResponse:
    cfg = get_app_settings()
    return HealthResponse(
        status="ok",
        environment=cfg.ENVIRONMENT,
        version=_package_version(),
    )


async def _check_postgres(session: SessionDep) -> ReadinessCheck:
    try:
        await session.execute(text("SELECT 1"))
    except Exception as exc:
        return ReadinessCheck(ok=False, detail=str(exc)[:200])
    return ReadinessCheck(ok=True)


async def _check_redis(http_request: Request) -> ReadinessCheck:
    runtime = getattr(http_request.app.state, "agent_runtime", None)
    redis = getattr(runtime, "redis", None)
    if redis is None:
        # No Redis client configured on this runtime (e.g. a test app) —
        # not a failure, just nothing to check.
        return ReadinessCheck(ok=True, detail="not configured")
    try:
        await redis.ping()
    except Exception as exc:
        return ReadinessCheck(ok=False, detail=str(exc)[:200])
    return ReadinessCheck(ok=True)


@router.get("/ready", summary="Readiness check — real dependency reachability")
async def get_ready(
    http_request: Request, response: Response, session: SessionDep
) -> ReadinessResponse:
    """Distinct from liveness (`/health`, which only proves the process is
    up): this actually reaches Postgres and Redis, so a load balancer can
    tell "process is running but can't serve traffic" apart from "process is
    dead" — see the hardening plan's Phase 8 (gap 6.1)."""
    postgres = await _check_postgres(session)
    redis = await _check_redis(http_request)
    ready = postgres.ok and redis.ok
    response.status_code = status.HTTP_200_OK if ready else status.HTTP_503_SERVICE_UNAVAILABLE
    return ReadinessResponse(ready=ready, checks={"postgres": postgres, "redis": redis})


@router.get("/domains/{domain}", summary="Domain health and readiness check")
async def get_domain_health(domain: str) -> dict[str, Any]:
    from src.agents.builder import build_agent
    from src.agents.vanilla_builder import build_vanilla_agent
    from src.connectors.registry import connector_registry
    from src.domains.registry import domain_registry
    from src.tools.registry import BUILTIN_CONNECTOR_NAME

    if domain not in domain_registry.names():
        return {
            "domain": domain,
            "status": "not_found",
            "checks": {
                "registered": False,
                "connector_status": False,
                "agent_compilable": False,
            },
        }

    plugin = domain_registry.resolve(domain)
    connector_names = plugin.connectors()

    connector_ok = True
    for c_name in connector_names:
        if c_name and c_name != BUILTIN_CONNECTOR_NAME:
            try:
                connector_registry.resolve(c_name)
            except Exception:
                connector_ok = False

    # A real build attempt (including ensure_ready(), which hits the
    # connector's live tools/list for MCP/rest_shim domains), not a
    # hardcoded True — mirrors what AgentRuntime.get_agent() actually does
    # on the first chat turn, so this check fails exactly when a real chat
    # request would.
    agent_compilable = True
    try:
        if hasattr(plugin, "ensure_ready"):
            await plugin.ensure_ready()
        agent_mode = getattr(plugin, "agent_mode", None) or (
            "react" if not plugin.subagents() else "multi_agent"
        )
        if agent_mode == "react":
            build_vanilla_agent(plugin, model="anthropic:claude-sonnet-5")
        else:
            build_agent(plugin, model="anthropic:claude-sonnet-5")
    except Exception:
        agent_compilable = False

    healthy = connector_ok and agent_compilable
    return {
        "domain": domain,
        "status": "healthy" if healthy else "degraded",
        "checks": {
            "registered": True,
            "connector_status": connector_ok,
            "agent_compilable": agent_compilable,
        },
    }


# Thresholds for /health/channels. Picked for a chat product: a customer waiting more
# than a minute for the first answer means the worker is down or stuck.
_MAX_PENDING_AGE_SECONDS = 60
_MAX_DEAD_LETTERS_PER_HOUR = 5


@router.get("/channels", summary="Channel pipeline health (for uptime checks and alerts)")
async def get_channel_health(response: Response, session: SessionDep) -> dict[str, Any]:
    """Aggregate-only (no business or customer data), so an uptime checker can poll it.

    - ``oldest_pending_seconds`` high  -> the channel worker is down or stuck
    - ``dead_letters_last_hour`` high  -> messages failing permanently (e.g. expired token)
    - ``failed_deliveries_last_hour``  -> replies Meta/Telegram refused
    - ``connections_needing_attention``-> a business's channel is disconnected/erroring
    """
    from datetime import datetime, timedelta

    from sqlalchemy import func, select

    from src.models.channel import ChannelConnection, ChannelDelivery, ChannelInboundEvent

    now = datetime.utcnow()
    hour_ago = now - timedelta(hours=1)
    oldest_pending = (
        await session.execute(
            select(func.min(ChannelInboundEvent.created_at)).where(
                ChannelInboundEvent.status.in_(("pending", "retry", "processing")),
                (ChannelInboundEvent.next_attempt_at.is_(None))
                | (ChannelInboundEvent.next_attempt_at <= now),
            )
        )
    ).scalar()
    dead_letters = (
        await session.execute(
            select(func.count()).where(
                ChannelInboundEvent.status == "dead_letter",
                ChannelInboundEvent.created_at >= hour_ago,
            )
        )
    ).scalar_one()
    failed_deliveries = (
        await session.execute(
            select(func.count()).where(
                ChannelDelivery.status == "failed", ChannelDelivery.created_at >= hour_ago
            )
        )
    ).scalar_one()
    attention = (
        await session.execute(
            select(func.count()).where(
                ChannelConnection.enabled.is_(True),
                ChannelConnection.status.in_(("attention", "disconnected")),
            )
        )
    ).scalar_one()
    pending_age = int((now - oldest_pending).total_seconds()) if oldest_pending else 0
    problems = []
    if pending_age > _MAX_PENDING_AGE_SECONDS:
        problems.append("worker_backlog")
    if dead_letters > _MAX_DEAD_LETTERS_PER_HOUR:
        problems.append("dead_letters")
    if attention:
        problems.append("connections_need_attention")
    response.status_code = (
        status.HTTP_503_SERVICE_UNAVAILABLE if "worker_backlog" in problems else status.HTTP_200_OK
    )
    return {
        "status": "ok" if not problems else "degraded",
        "problems": problems,
        "oldest_pending_seconds": pending_age,
        "dead_letters_last_hour": dead_letters,
        "failed_deliveries_last_hour": failed_deliveries,
        "connections_needing_attention": attention,
    }


def _package_version() -> str:
    try:
        return version("torri-agent")
    except PackageNotFoundError:  # running from source without `uv sync`
        return "0.0.0-dev"
