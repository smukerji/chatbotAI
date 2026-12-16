"""Data shape for a connector definition read from config (YAML/DB), not env
classes hardcoded per connector. `McpConnectorSettings` (src/core/config.py)
stays as the *runtime* object McpClient/McpAuthManager take, but its field
values now come from a parsed ConnectorDef instead of one fixed MCP_* env
prefix — so adding a second connector (Gmail, Telegram, a second clinic
tenant, ...) is a new config entry, not a new Settings subclass.

Secrets are never inlined in config: IDENTIFIER/PASSWORD/etc. are given as
`${ENV_VAR_NAME}` references, resolved at load time from the process
environment, falling back to .env (read the same way pydantic-settings'
BaseSettings reads it — without mutating os.environ) — so this matches the
rest of the app's existing single source of truth for local secrets instead
of requiring them to be exported into the shell separately. This keeps
credentials out of any config file that might be checked into version
control or stored in a database.
"""

from __future__ import annotations

import os
import re
from functools import lru_cache
from typing import Any

from dotenv import dotenv_values
from pydantic import BaseModel, Field, field_validator, model_validator

_ENV_REF = re.compile(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$")


@lru_cache
def _dotenv_fallback() -> dict[str, str | None]:
    return dotenv_values(".env")


def _lookup_env(name: str) -> str | None:
    if name in os.environ:
        return os.environ[name]
    return _dotenv_fallback().get(name)


def resolve_env_refs(value: Any) -> Any:
    """Recursively resolve `${VAR_NAME}` string values: real process env vars
    win, .env is the fallback. A reference to an unset var resolves to None
    (not an empty string, so it round-trips through McpConnectorSettings' own
    blank-to-none validators correctly) rather than raising — a connector
    without credentials configured yet should fail at first *use*
    (McpAuthManager._login's `configured` check), not at config-load time,
    since not every registered connector needs to be reachable for the
    harness to boot."""
    if isinstance(value, str):
        match = _ENV_REF.match(value)
        if match:
            return _lookup_env(match.group(1))
        return value
    if isinstance(value, list):
        return [resolve_env_refs(item) for item in value]
    if isinstance(value, dict):
        return {k: resolve_env_refs(v) for k, v in value.items()}
    return value


class RestEndpointDef(BaseModel):
    """One REST API operation, declared purely in config — the analogue of
    one entry in a real MCP server's own tools/list catalog. `inputSchema`/
    `outputSchema` are kept as loose JSON-Schema dicts (not nested pydantic
    models) because RestShimClient.list_tools() must hand these back verbatim
    in the exact tool-dict shape McpClient.list_tools() already returns —
    dynamic_tools.py's _make_tool() reads tool_def["inputSchema"] straight off
    that dict and builds a StructuredTool from it. Any stricter typing here
    would need an extra model_dump() step in the shim to undo it."""

    name: str
    method: str = "GET"
    path: str
    description: str = ""
    inputSchema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )
    outputSchema: dict[str, Any] | None = None

    @field_validator("method")
    @classmethod
    def known_http_method(cls, v: str) -> str:
        upper = v.upper()
        if upper not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            raise ValueError(f"unsupported REST method {v!r}")
        return upper


class McpConnectorDef(BaseModel):
    """One connector, as it appears in config/connectors.yaml. `name` is the
    key other config (domain definitions) reference via `connectors:`.

    `type: mcp` (default) talks to a real external MCP server. `type:
    rest_shim` declares a plain REST API's endpoints in `endpoints` instead —
    RestShimClient (src/connectors/rest_shim.py) fronts it with the same
    initialize/list_tools/call_tool surface McpClient exposes, so a REST
    backend becomes a connector from config alone, never a hand-written MCP
    server. See docs/agent-harness-architecture.md and the hardening plan's
    Phase 2 for why this mirrors MCP's own tool shape rather than inventing a
    parallel one."""

    name: str
    type: str = "mcp"
    url: str = ""
    auth_type: str = "login_password"
    auth_url: str = ""
    refresh_url: str | None = None
    identifier: str | None = None
    password: str | None = None
    api_key: str | None = None
    business_id: str = ""
    token_lifetime_ms: int = 30 * 60 * 1000
    token_refresh_buffer_ms: int = 2 * 60 * 1000
    endpoints: list[RestEndpointDef] = Field(default_factory=list)
    """Only meaningful (and required to be non-empty) when type == 'rest_shim'."""

    @field_validator("type")
    @classmethod
    def known_connector_type(cls, v: str) -> str:
        if v not in ("mcp", "builtin", "rest_shim"):
            raise ValueError(
                f"unsupported connector type {v!r}; supported: 'mcp', 'builtin', 'rest_shim'"
            )
        return v

    @field_validator("auth_type")
    @classmethod
    def known_auth_type(cls, v: str) -> str:
        if v not in ("login_password", "api_key", "none"):
            raise ValueError(f"unsupported auth_type {v!r}")
        return v

    @model_validator(mode="after")
    def _type_specific_requirements(self) -> McpConnectorDef:
        if self.type == "rest_shim":
            if not self.endpoints:
                raise ValueError(
                    f"connector {self.name!r} has type='rest_shim' but declares no endpoints"
                )
            if not self.url:
                raise ValueError(f"connector {self.name!r} has type='rest_shim' but no base 'url'")
        elif self.type == "mcp" and not self.url:
            raise ValueError(f"connector {self.name!r} has type='mcp' but no 'url'")
        return self


class ConnectorsFile(BaseModel):
    connectors: list[McpConnectorDef] = Field(default_factory=list)
