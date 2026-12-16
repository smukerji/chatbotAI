"""Shared helper for busting AgentRuntime's per-domain build cache from a
route handler. Any mutation that changes what a domain's agent should look
like (subagent config, connector attach/detach/rotate, tool bindings) must
call this, or a cached agent silently keeps running with stale tools until
the process restarts."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from fastapi import Request


def invalidate_agent_cache(http_request: Request, domain: str, *, deleted: bool = False) -> None:
    runtime = getattr(http_request.app.state, "agent_runtime", None)
    if runtime is not None:
        runtime.invalidate_domain(domain, deleted=deleted)
