"""JSON-RPC MCP client over HTTP (with SSE payload support), per-connector instance.

Ported from apps/api/src/services/mcp/client.py: the transport/session/SSE
mechanics are unchanged (this protocol is generic across any MCP server). The
difference is this client takes its own McpConnectorSettings + McpAuthManager
per instance instead of reading one hardcoded global — a domain plugin can
build one of these per tenant/backend it needs to reach.
"""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Any

import httpx
import structlog

from src.connectors.errors import NonRetryableToolError, is_non_retryable_status
from src.connectors.mcp_auth import McpAuthManager

if TYPE_CHECKING:
    from src.core.config import McpConnectorSettings

log = structlog.get_logger(__name__)

_NON_RETRYABLE_ERROR = re.compile(r"(?:^|\D)(?:400|401|403|404|409|422)(?:\D|$)")
# Matches "not found" as well as an upstream error *code* like
# CLINIC_USER_PHONE_NOT_FOUND, where the words are joined by an underscore
# instead of a space. Also matches DKL's "The selected treatment could not be
# found", which has "be" between the words and so slips past the first form:
# a wrong id is a request-level error no retry can fix.
_NOT_FOUND_ERROR = re.compile(r"not[_\s]found|could\s+not\s+be\s+found")


def _is_non_retryable_error(message: str) -> bool:
    """True for provider responses a second identical call cannot fix.

    Message-based on purpose: this covers the two error paths below that
    never have a real HTTP status code to check (a JSON-RPC error object, or
    an `isError` tool-result envelope returned inside an HTTP 200). Where a
    real status code IS available (the outer transport check in `call()`),
    use `is_non_retryable_status()` directly instead of formatting a message
    just to regex the code back out of it."""
    normalized = message.casefold()
    return (
        bool(_NON_RETRYABLE_ERROR.search(message))
        or bool(_NOT_FOUND_ERROR.search(normalized))
        or any(
            phrase in normalized
            for phrase in (
                "validation failed",
                "resource not accessible",
                "bad credentials",
                "requires authentication",
            )
        )
    )


def _parse_sse_or_json(text: str) -> dict[str, Any]:
    data_lines = [
        line[5:].strip() for line in text.splitlines() if line.strip().startswith("data:")
    ]
    if data_lines:
        return json.loads(data_lines[-1])  # type: ignore[no-any-return]
    return json.loads(text)  # type: ignore[no-any-return]


def _deep_parse_json_strings(value: Any, depth: int = 0) -> Any:
    """Unwrap nested JSON strings inside MCP text content blocks."""
    if depth > 8:
        return value
    if isinstance(value, str):
        trimmed = value.strip()
        if (trimmed.startswith("{") and trimmed.endswith("}")) or (
            trimmed.startswith("[") and trimmed.endswith("]")
        ):
            try:
                return _deep_parse_json_strings(json.loads(trimmed), depth + 1)
            except json.JSONDecodeError:
                return value
        return value
    if isinstance(value, list):
        return [_deep_parse_json_strings(item, depth + 1) for item in value]
    if isinstance(value, dict):
        return {k: _deep_parse_json_strings(v, depth + 1) for k, v in value.items()}
    return value


# Bounds `data` in the raised message. A server is free to attach an arbitrarily
# large blob there; this text becomes a ToolMessage the model reads (and that
# gets replayed from the checkpoint on later turns), so it needs a ceiling.
_MAX_ERROR_DATA_CHARS = 500


def _format_jsonrpc_error(err: Any) -> str:
    """Render a JSON-RPC error object as one actionable line.

    Previously only `message` survived, so a server replying
    `{"code": -32602, "message": "Invalid params",
      "data": {"field": "date", "expected": "YYYY-MM-DD"}}`
    reached the model as the bare string "Invalid params" — true, but useless:
    nothing said *which* field or *what* format. `code` and `data` are exactly
    where MCP servers put the part a model can act on, and with tool errors now
    returned to the model as a ToolMessage (see GuardrailConfig.tool_retry_max)
    that detail is what makes a corrected retry possible instead of a guess.
    """
    if not isinstance(err, dict):
        return str(err)

    message = str(err.get("message") or "MCP error")
    code = err.get("code")
    if code is not None:
        message = f"{message} (code {code})"

    data = err.get("data")
    if data not in (None, "", {}, []):
        rendered = data if isinstance(data, str) else json.dumps(data, default=str)
        if len(rendered) > _MAX_ERROR_DATA_CHARS:
            rendered = rendered[:_MAX_ERROR_DATA_CHARS] + "... [truncated]"
        message = f"{message}: {rendered}"
    return message


def _tool_result_error(result: Any) -> str | None:
    """Extract an MCP tool-level error from an otherwise valid JSON-RPC reply.

    MCP uses JSON-RPC success for a completed `tools/call` transport even
    when the tool itself failed; remote GitHub returns `{isError: true}` with
    a human-readable text content block for permission failures. Treating
    that as success made the UI show a green tool call after GitHub rejected
    the write.
    """
    if not isinstance(result, dict):
        return None
    content = result.get("content")
    if isinstance(content, list):
        messages = [
            str(block.get("text"))
            for block in content
            if isinstance(block, dict) and block.get("type") == "text" and block.get("text")
        ]
        if messages:
            message = "\n".join(messages)[:_MAX_ERROR_DATA_CHARS]
            # A few MCP GitHub adapters incorrectly return a successful
            # tools/call envelope while placing their REST error in text.
            # Treat this narrow, provider-shaped failure as terminal so the
            # model cannot claim success or loop on a branch that is absent.
            if result.get("isError") or "failed to resolve git reference" in message.casefold():
                return message
    if result.get("isError"):
        return "MCP tool reported an error"
    return None


class McpClient:
    """One instance per connector (clinic backend, Gmail, Telegram, ...).

    No module-level singleton — a ConnectorRegistry (Phase 3b) holds one of
    these per named connector, each with its own settings/auth/session state.
    """

    def __init__(self, settings: McpConnectorSettings, auth: McpAuthManager | None = None) -> None:
        self._settings = settings
        self._auth = auth or McpAuthManager(settings)
        self._request_id = 1
        self._initialized = False
        self._session_id: str | None = None
        self._tools_cache: list[dict[str, Any]] | None = None

    @property
    def business_id(self) -> str:
        return self._settings.BUSINESS_ID

    @property
    def settings(self) -> McpConnectorSettings:
        """Public accessor so callers (e.g. the domain-detail API) can read
        URL/auth_type/etc. for either a YAML- or DB-sourced connector without
        branching on where it came from — both produce the same McpClient."""
        return self._settings

    @property
    def auth(self) -> McpAuthManager:
        """Public accessor so a caller reaching a REST endpoint alongside this
        connector's own MCP tool calls (e.g. DKL's `/clinic-agent`, resolved
        live per turn — see domains/dkl/live_overlay.py) reuses this same
        registered connector's cached two-tier token instead of logging in a
        second time for the same clinic."""
        return self._auth

    def reset(self) -> None:
        self._initialized = False
        self._session_id = None
        self._request_id = 1
        self._tools_cache = None

    async def initialize(self) -> Any:
        result = await self.call(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "torri-agent", "version": "0.1.0"},
            },
        )
        self._initialized = True
        return result

    async def ensure_initialized(self) -> None:
        if not self._initialized:
            await self.initialize()

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        """The full tool catalog this connector's server actually exposes right
        now — the source of truth dynamic tool resolution (Phase 3's tool
        resolver) builds StructuredTools from, instead of hand-authored schemas
        that can drift from what the server really supports."""
        if self._tools_cache is not None and not refresh:
            return self._tools_cache
        await self.ensure_initialized()
        result = await self.call("tools/list", {})
        tools = result.get("tools") if isinstance(result, dict) else None
        self._tools_cache = tools if isinstance(tools, list) else []
        return self._tools_cache

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        business_id: str | None = None,
    ) -> Any:
        await self.ensure_initialized()
        result = await self.call(
            "tools/call",
            {"name": name, "arguments": arguments or {}},
            business_id=business_id,
        )
        result = _deep_parse_json_strings(result)
        if error := _tool_result_error(result):
            if _is_non_retryable_error(error):
                raise NonRetryableToolError(error)
            raise RuntimeError(error)
        return result

    async def call(
        self,
        method: str,
        params: dict[str, Any],
        *,
        business_id: str | None = None,
    ) -> Any:
        req_id = self._request_id
        self._request_id += 1
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}

        token = await self._auth.get_access_token()
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "x-business-id": business_id or self._settings.BUSINESS_ID,
        }
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        if self._session_id:
            headers["mcp-session-id"] = self._session_id

        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.post(self._settings.URL, headers=headers, json=payload)

        session_header = response.headers.get("mcp-session-id") or response.headers.get(
            "Mcp-Session-Id"
        )
        if session_header:
            self._session_id = session_header

        text = response.text
        if not response.is_success:
            message = f"MCP request failed ({response.status_code}): {text[:500]}"
            if is_non_retryable_status(response.status_code):
                raise NonRetryableToolError(message, status_code=response.status_code)
            raise RuntimeError(message)

        try:
            parsed = _parse_sse_or_json(text)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Invalid MCP response: {text[:500]}") from exc

        if parsed.get("error"):
            message = _format_jsonrpc_error(parsed["error"])
            if _is_non_retryable_error(message):
                raise NonRetryableToolError(message)
            raise RuntimeError(message)

        return parsed.get("result")
