"""Fetch recent LangSmith traces for the admin dashboard's logs view.

Ported from apps/api/src/core/langsmith_logs.py's fetch mechanics (project
resolution, run-shape extraction, latency/error formatting) — the harness
traces its own agent turns (domain/session_id/user_id metadata) rather than
apps/api's doctor_id/business_id shape, so the metadata subset differs.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

import structlog

from src.core.config import get_observability_settings
from src.core.observability import (
    ensure_langsmith_project,
    langsmith_project_candidates,
    resolve_langsmith_project_name,
)
from src.schemas.observability import LangSmithRunOut, LangSmithRunsOut

log = structlog.get_logger(__name__)

_METADATA_KEYS = (
    "domain",
    "session_id",
    "user_id",
)


def _latency_ms(start: datetime | None, end: datetime | None) -> float | None:
    if start is None or end is None:
        return None
    start_utc = start if start.tzinfo else start.replace(tzinfo=UTC)
    end_utc = end if end.tzinfo else end.replace(tzinfo=UTC)
    return round((end_utc - start_utc).total_seconds() * 1000, 1)


def _error_preview(error: Any) -> str | None:
    if not error:
        return None
    text = str(error).strip()
    return text[:500] if text else None


def _metadata_subset(raw: Any) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    if isinstance(raw, dict):
        merged.update(raw)
        nested = raw.get("metadata")
        if isinstance(nested, dict):
            merged.update(nested)
    return {key: merged[key] for key in _METADATA_KEYS if key in merged}


def _fetch_runs_sync(*, limit: int) -> tuple[list[LangSmithRunOut], str]:
    from langsmith import Client

    settings = get_observability_settings()
    client = Client(api_key=settings.API_KEY)
    runs_by_id: dict[str, LangSmithRunOut] = {}
    primary_project = resolve_langsmith_project_name()

    for project_name in langsmith_project_candidates():
        ensure_langsmith_project(api_key=settings.API_KEY, project_name=project_name)
        for run in client.list_runs(project_name=project_name, is_root=True, limit=limit):
            run_id = str(run.id)
            if run_id in runs_by_id:
                continue
            extra = getattr(run, "extra", None)
            metadata_raw = getattr(run, "metadata", None)
            merged_meta: dict[str, Any] = {}
            if isinstance(metadata_raw, dict):
                merged_meta.update(metadata_raw)
            if isinstance(extra, dict):
                merged_meta.update(extra)
            metadata = _metadata_subset(merged_meta)
            trace_url = client.get_run_url(run=run, project_name=project_name)
            runs_by_id[run_id] = LangSmithRunOut(
                id=run_id,
                name=run.name or "unnamed-run",
                run_type=run.run_type or "chain",
                status=getattr(run, "status", None),
                started_at=getattr(run, "start_time", None),
                latency_ms=_latency_ms(
                    getattr(run, "start_time", None), getattr(run, "end_time", None)
                ),
                error_preview=_error_preview(getattr(run, "error", None)),
                total_tokens=getattr(run, "total_tokens", None),
                prompt_tokens=getattr(run, "prompt_tokens", None),
                completion_tokens=getattr(run, "completion_tokens", None),
                tags=list(getattr(run, "tags", None) or []),
                metadata=metadata,
                trace_url=trace_url,
            )
        if len(runs_by_id) >= limit:
            break

    runs = sorted(
        runs_by_id.values(),
        key=lambda run: run.started_at or datetime.min.replace(tzinfo=UTC),
        reverse=True,
    )[:limit]
    return runs, primary_project


async def fetch_recent_langsmith_runs(*, limit: int = 25) -> LangSmithRunsOut:
    """Return recent root traces from the configured LangSmith project."""
    settings = get_observability_settings()
    project_name = resolve_langsmith_project_name()

    if not settings.active:
        return LangSmithRunsOut(
            langsmith_enabled=False,
            langsmith_project=project_name,
            runs=[],
            message=(
                "LangSmith tracing is disabled. Set LANGSMITH_ENABLED=true and "
                "LANGSMITH_API_KEY in apps/agent-harness/.env."
            ),
        )

    try:
        runs, project_name = await asyncio.to_thread(_fetch_runs_sync, limit=limit)
    except Exception as exc:
        log.warning("langsmith_runs_fetch_failed", error=str(exc))
        return LangSmithRunsOut(
            langsmith_enabled=True,
            langsmith_project=project_name,
            runs=[],
            message=f"Could not fetch LangSmith runs: {exc}",
        )

    return LangSmithRunsOut(
        langsmith_enabled=True,
        langsmith_project=project_name,
        runs=runs,
        message=None if runs else "No traces yet. Trigger a chat turn to a domain agent.",
    )
