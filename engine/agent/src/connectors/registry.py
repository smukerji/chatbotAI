"""Keeps track of configured connectors, keyed by name.

Each domain plugin declares which connector names it needs (DomainPlugin.connectors())
and resolves the actual client instance here — the plugin never hardcodes a
client/settings pair itself, so pointing the same plugin at a different
clinic tenant, a different MCP server, or a different REST backend is a
config change, not a code change.

A resolved client is either a real McpClient or a RestShimClient
(src/connectors/rest_shim.py) — both expose the same initialize/list_tools/
call_tool surface, so ConnectorRegistry (and everything downstream:
dynamic_tools.py, ConfigDomainPlugin) never branches on which one it holds.
Which concrete client gets built for a given connector definition is decided
once, in loader.py (the existing def-to-settings construction seam for both
YAML and DB-sourced connectors) — register() itself just stores whatever
client it's handed.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

import structlog

from src.connectors.circuit import CircuitBreakingConnectorClient
from src.connectors.mcp_client import McpClient

if TYPE_CHECKING:
    from src.core.config import McpConnectorSettings

log = structlog.get_logger(__name__)


@runtime_checkable
class ConnectorClient(Protocol):
    """The wire-level surface a connector client must expose — McpClient's
    own shape. RestShimClient implements this too; nothing else in the
    codebase needs to know which one it's holding."""

    @property
    def business_id(self) -> str: ...

    @property
    def settings(self) -> McpConnectorSettings: ...

    async def initialize(self) -> Any: ...

    async def ensure_initialized(self) -> None: ...

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]: ...

    async def call_tool(
        self, name: str, arguments: dict[str, Any] | None = None, *, business_id: str | None = None
    ) -> Any: ...


class UnknownConnectorError(KeyError):
    def __init__(self, name: str, known: list[str]) -> None:
        super().__init__(f"unknown connector {name!r}; registered: {known}")
        self.name = name
        self.known = known


class LiveRegistryConnector:
    """A stable tool-wrapper target that resolves its client at call time.

    Compiled LangGraph agents intentionally outlive a single chat turn.  A
    captured MCP client, however, must not outlive a credential update: doing
    so sends an old token until the graph cache happens to be rebuilt.  This
    proxy keeps the compiled tool stable while looking up the current
    registered client for every operation.
    """

    def __init__(self, registry: ConnectorRegistry, name: str) -> None:
        self._registry = registry
        self.name = name

    def _current(self) -> ConnectorClient:
        return self._registry.resolve(self.name)

    @property
    def business_id(self) -> str:
        return self._current().business_id

    @property
    def settings(self) -> McpConnectorSettings:
        return self._current().settings

    async def initialize(self) -> Any:
        return await self._current().initialize()

    async def ensure_initialized(self) -> None:
        await self._current().ensure_initialized()

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        return await self._current().list_tools(refresh=refresh)

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        business_id: str | None = None,
    ) -> Any:
        return await self._current().call_tool(name, arguments, business_id=business_id)


class ConnectorRegistry:
    def __init__(self) -> None:
        self._clients: dict[str, ConnectorClient] = {}

    def register(self, name: str, settings: McpConnectorSettings) -> ConnectorClient:
        """Register a plain MCP connector from settings — unchanged shape for
        existing callers/tests. Non-MCP connector types (rest_shim) are built
        by loader.py and stored via register_client() instead, since they need
        more than a settings object (an endpoint list) to construct. Returns
        the circuit-breaker-wrapped client (see register_client), not the
        bare McpClient — resolve() returns the same wrapped instance, so
        callers that capture this return value and later resolve() by name
        still get object identity."""
        client = McpClient(settings)
        return self.register_client(name, client)

    def register_client(self, name: str, client: ConnectorClient) -> ConnectorClient:
        """Store an already-built client of any connector type, wrapped in
        the circuit-breaker-lite so every connector call_tool (regardless of
        type or source) short-circuits on repeated failures instead of
        re-waiting the full timeout on every request to a dead backend."""
        if name in self._clients:
            log.warning("connector_overwritten", name=name)
        wrapped = CircuitBreakingConnectorClient(name, client)
        self._clients[name] = wrapped
        return wrapped

    def resolve(self, name: str) -> ConnectorClient:
        try:
            return self._clients[name]
        except KeyError:
            raise UnknownConnectorError(name, sorted(self._clients)) from None

    def live(self, name: str) -> LiveRegistryConnector:
        """Return a call-time view after verifying the connector exists."""
        self.resolve(name)
        return LiveRegistryConnector(self, name)

    def names(self) -> list[str]:
        return sorted(self._clients)

    def unregister(self, name: str) -> None:
        self._clients.pop(name, None)


connector_registry = ConnectorRegistry()
