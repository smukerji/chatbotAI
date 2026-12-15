"""Circuit-breaker-lite for connector calls: a simple per-connector failure
counter with a cooldown window, not a full circuit-breaker library. Wraps
any ConnectorClient (McpClient or RestShimClient — both already share the
same interface) so an unreachable connector fails fast on subsequent calls
instead of every request re-waiting the full timeout before failing.

State lives in-process (matches the harness's existing --workers 4 posture:
each worker trips its own breaker independently, same as the local agent
cache before Phase 5's pub/sub) — a shared/cross-worker breaker isn't worth
the complexity for what's fundamentally a fast-fail optimization, not a
correctness requirement.
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any

import structlog

from src.connectors.errors import NonRetryableToolError

if TYPE_CHECKING:
    from src.connectors.registry import ConnectorClient
    from src.core.config import McpConnectorSettings

log = structlog.get_logger(__name__)

_FAILURE_THRESHOLD = 3
"""Consecutive failures before the breaker opens."""

_COOLDOWN_SECONDS = 30.0
"""How long the breaker stays open before allowing one trial call through."""


class ConnectorCircuitOpenError(RuntimeError):
    def __init__(self, connector_name: str, *, retry_after: float) -> None:
        super().__init__(
            f"connector {connector_name!r} is temporarily unavailable "
            f"(circuit open, retry in {retry_after:.0f}s)"
        )
        self.connector_name = connector_name
        self.retry_after = retry_after


class _BreakerState:
    def __init__(self) -> None:
        self.consecutive_failures = 0
        self.opened_at: float | None = None

    def record_success(self) -> None:
        self.consecutive_failures = 0
        self.opened_at = None

    def record_failure(self) -> None:
        self.consecutive_failures += 1
        if self.consecutive_failures >= _FAILURE_THRESHOLD and self.opened_at is None:
            self.opened_at = time.monotonic()

    def blocked(self) -> float | None:
        """None if calls should proceed; otherwise the remaining cooldown
        seconds. Half-open: once cooldown elapses, let exactly one call
        through to test recovery rather than staying open indefinitely."""
        if self.opened_at is None:
            return None
        elapsed = time.monotonic() - self.opened_at
        remaining = _COOLDOWN_SECONDS - elapsed
        if remaining <= 0:
            self.opened_at = None  # half-open trial starting now
            return None
        return remaining


class CircuitBreakingConnectorClient:
    """Wraps a ConnectorClient's call_tool with the failure counter above.
    list_tools/initialize pass through unguarded — a stale tool catalog read
    is cheap and often cached (see McpClient/RestShimClient's own caching),
    so the breaker only needs to protect the expensive/side-effecting path."""

    def __init__(self, name: str, inner: ConnectorClient) -> None:
        self._name = name
        self._inner = inner
        self._state = _BreakerState()

    @property
    def inner(self) -> ConnectorClient:
        """The unwrapped client — e.g. for callers/tests that need to check
        the real connector type (McpClient vs RestShimClient) rather than the
        breaker wrapper every registered connector is returned as."""
        return self._inner

    @property
    def name(self) -> str:
        """The registry key this client was registered under — lets a caller
        (e.g. dynamic_tools.py's turn-tool-cache key) discriminate between
        two different connectors/connections without needing the unwrapped
        client, since resolve() always returns this wrapper."""
        return self._name

    @property
    def business_id(self) -> str:
        return self._inner.business_id

    @property
    def settings(self) -> McpConnectorSettings:
        return self._inner.settings

    async def initialize(self) -> Any:
        return await self._inner.initialize()

    async def ensure_initialized(self) -> None:
        await self._inner.ensure_initialized()

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        return await self._inner.list_tools(refresh=refresh)

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        business_id: str | None = None,
    ) -> Any:
        remaining = self._state.blocked()
        if remaining is not None:
            raise ConnectorCircuitOpenError(self._name, retry_after=remaining)

        try:
            result = await self._inner.call_tool(name, arguments, business_id=business_id)
        except NonRetryableToolError:
            # A bad request (invalid/expired argument, malformed input) says
            # nothing about whether the connector itself is reachable — don't
            # let it spend the failure budget that exists to detect a
            # genuinely broken connector. Left uncounted rather than treated
            # as a success too: it shouldn't reset a real streak of failures
            # any more than it should extend one.
            raise
        except Exception:
            self._state.record_failure()
            if self._state.opened_at is not None:
                log.warning(
                    "connector_circuit_opened",
                    connector=self._name,
                    consecutive_failures=self._state.consecutive_failures,
                )
            raise
        else:
            self._state.record_success()
            return result
