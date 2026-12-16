"""The domain-plugin contract.

A "domain" (clinic today; a future domain tomorrow) is anything that supplies
these four things deepagents already accepts as first-class create_deep_agent
arguments: subagents, tools, middleware, and a memory backend. DomainPlugin is
deliberately *not* a new agent framework — it's a thin, checkable seam so the
harness can look up "what does this domain provide" by name instead of every
call site hardcoding `if domain == "support"`.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol, runtime_checkable

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from deepagents import CompiledSubAgent, SubAgent
    from deepagents.backends import BackendProtocol
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.tools import BaseTool

    from src.domains.config import DomainConfig


@runtime_checkable
class DomainPlugin(Protocol):
    """What every domain must supply to be registered with the harness."""

    name: str

    def subagents(self) -> Sequence[SubAgent | CompiledSubAgent]:
        """Delegable specialists for this domain (e.g. identity, catalog, booking)."""
        ...

    def tools(self) -> Sequence[BaseTool | Callable[..., object]]:
        """Top-level tools available to this domain's root agent."""
        ...

    def middleware(self) -> Sequence[AgentMiddleware]:
        """Domain-specific middleware layered on top of harness-global middleware
        (e.g. per-domain human-in-the-loop confirmation gates — see Phase 4)."""
        ...

    def backend(self) -> BackendProtocol:
        """Memory backend for this domain's agent state (StateBackend, StoreBackend,
        CompositeBackend, ...) — see Phase 5 for how this maps onto shared Redis."""
        ...

    def connectors(self) -> Sequence[str]:
        """Names into the connector registry (Phase 3b) this domain depends on,
        e.g. ["clinic-backend"] or ["gmail", "telegram"]."""
        ...

    def config(self) -> DomainConfig:
        """Skills, filesystem permissions, and guardrail middleware for this
        domain — see src/domains/config.py. Kept separate from middleware()
        because guardrails are declarative (limits/detector names) the harness
        assembles into real middleware, whereas middleware() is for anything
        that needs a hand-built AgentMiddleware instance."""
        ...
