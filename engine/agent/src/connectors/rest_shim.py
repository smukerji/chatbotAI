"""RestShimClient — a single, generic, config-driven adapter that fronts a
plain REST API with the exact initialize/list_tools/call_tool surface
McpClient already exposes.

This is not a second connector protocol: it satisfies McpClient's own
interface, so ConnectorRegistry, dynamic_tools.py, and ConfigDomainPlugin need
zero changes to accept a rest_shim-typed connector alongside real MCP ones.
Onboarding a new REST backend is a RestEndpointDef list in config/connectors
.yaml (or, in a later phase, a DB row) — never a new Python module. See
docs/agent-harness-architecture.md and the hardening plan's Phase 2 for why
this mirrors MCP's tool shape (inputSchema/outputSchema, tools/list, tools/
call) rather than inventing a parallel one.
"""

from __future__ import annotations

from string import Formatter
from typing import TYPE_CHECKING, Any

import httpx
import structlog

from src.connectors.errors import (
    NonRetryableToolError,
    TemporarilyUnavailableToolError,
    is_non_retryable_status,
)

if TYPE_CHECKING:
    from src.connectors.schema import RestEndpointDef
    from src.core.config import McpConnectorSettings

log = structlog.get_logger(__name__)

_PATH_FORMATTER = Formatter()
_CONNECT_TIMEOUT_SECONDS = 3.0
_REQUEST_TIMEOUT_SECONDS = 12.0


def _path_params(path: str) -> set[str]:
    return {name for _, name, _, _ in _PATH_FORMATTER.parse(path) if name}


class RestShimClient:
    """One instance per rest_shim connector. Mirrors McpClient's public
    surface (business_id, settings, reset, initialize, ensure_initialized,
    list_tools, call_tool) so callers never need to know which connector type
    they're holding."""

    def __init__(self, settings: McpConnectorSettings, endpoints: list[RestEndpointDef]) -> None:
        self._settings = settings
        self._endpoints = {e.name: e for e in endpoints}
        self._initialized = False

    @property
    def business_id(self) -> str:
        return self._settings.BUSINESS_ID

    @property
    def settings(self) -> McpConnectorSettings:
        return self._settings

    def reset(self) -> None:
        self._initialized = False

    async def initialize(self) -> Any:
        self._initialized = True
        return {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}}

    async def ensure_initialized(self) -> None:
        if not self._initialized:
            await self.initialize()

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]:  # noqa: ARG002
        """The declared endpoint catalog, in the same tool-dict shape
        McpClient.list_tools() returns from a real server's tools/list — same
        keys (name/description/inputSchema/outputSchema), so dynamic_tools.py's
        _make_tool() needs no branching to consume either source."""
        await self.ensure_initialized()
        return [
            {
                "name": endpoint.name,
                "description": endpoint.description or f"REST endpoint {endpoint.name}.",
                "inputSchema": endpoint.inputSchema,
                **({"outputSchema": endpoint.outputSchema} if endpoint.outputSchema else {}),
            }
            for endpoint in self._endpoints.values()
        ]

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        business_id: str | None = None,  # noqa: ARG002 - accepted for interface parity with McpClient
    ) -> Any:
        await self.ensure_initialized()
        try:
            endpoint = self._endpoints[name]
        except KeyError:
            raise RuntimeError(
                f"REST shim connector does not expose tool {name!r}; "
                f"available: {sorted(self._endpoints)}"
            ) from None

        args = dict(arguments or {})
        path_param_names = _path_params(endpoint.path)
        path_args = {k: args.pop(k) for k in path_param_names if k in args}
        try:
            path = endpoint.path.format(**path_args)
        except KeyError as exc:
            raise RuntimeError(
                f"REST shim tool {name!r} missing required path argument: {exc}"
            ) from exc

        url = f"{self._settings.URL.rstrip('/')}/{path.lstrip('/')}"
        headers: dict[str, str] = {}
        if self._settings.API_KEY:
            headers["Authorization"] = f"Bearer {self._settings.API_KEY}"

        timeout = httpx.Timeout(_REQUEST_TIMEOUT_SECONDS, connect=_CONNECT_TIMEOUT_SECONDS)
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                if endpoint.method == "GET":
                    response = await client.get(url, headers=headers, params=args)
                else:
                    response = await client.request(
                        endpoint.method, url, headers=headers, json=args
                    )
        except httpx.TimeoutException as exc:
            log.warning(
                "rest_shim_tool_timed_out",
                tool_name=name,
                method=endpoint.method,
                timeout_seconds=_REQUEST_TIMEOUT_SECONDS,
            )
            raise TemporarilyUnavailableToolError(
                "The clinic system is temporarily unavailable. Please try again shortly."
            ) from exc

        if not response.is_success:
            message = f"REST shim request failed ({response.status_code}): {response.text[:500]}"
            if is_non_retryable_status(response.status_code):
                # A validation/auth/not-found error, not evidence the connector
                # itself is down — see errors.py's NonRetryableToolError for why
                # this matters to both the retry middleware and the circuit
                # breaker wrapping this client.
                raise NonRetryableToolError(message, status_code=response.status_code)
            raise RuntimeError(message)

        try:
            return response.json()
        except ValueError:
            return response.text
