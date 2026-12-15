"""Pydantic schemas for domain-scoped catalog connector auth."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class McpToolBindingRequest(BaseModel):
    catalog_entry_id: str
    connection_id: str
    source_tool: str
    exposed_name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*__[a-z0-9][a-z0-9-_]*$")
    enabled: bool = True
    interrupt_on: bool = False


class McpToolBindingsUpdateRequest(BaseModel):
    bindings: list[McpToolBindingRequest]

    @model_validator(mode="after")
    def _unique_exposed_names(self) -> McpToolBindingsUpdateRequest:
        names = [binding.exposed_name for binding in self.bindings]
        duplicates = sorted({name for name in names if names.count(name) > 1})
        if duplicates:
            raise ValueError(f"duplicate exposed tool name(s): {duplicates}")
        return self


class DomainCatalogConnectionOut(BaseModel):
    id: str
    domain: str
    catalog_entry_id: str
    connection_name: str = ""
    display_name: str = ""
    category: str = ""
    kind: str = ""
    icon_path: str = ""
    auth_type: str
    status: str
    enabled: bool = True
    """False = excluded from the live connector registry without deleting
    saved credentials — see register_catalog_connection."""
    identifier: str = ""
    has_password: bool = False
    has_api_key: bool = False
    mcp_url: str = ""
    auth_url: str = ""
    disabled_tools: list[str] = Field(default_factory=list)
    """Tool names from this connection's live MCP catalog turned off for this
    domain — filtered out of a bound subagent's resolved tools at
    ensure_ready() time (see generic_plugin.py)."""
    created_at: datetime
    updated_at: datetime
    created_subagent_name: str | None = None
    """Set only on the response to a fresh connect (is_new=True) that
    succeeded in auto-creating a routable subagent — see auto_subagent.py.
    None on every other response, including updates to an existing
    connection and a connect whose auto-creation failed/was skipped."""


class DomainCatalogConnectionTestResult(BaseModel):
    """Safe, operator-facing result of verifying an MCP connection."""

    ok: bool
    status: Literal[
        "healthy", "expired", "unauthorized", "unavailable", "contract_failed", "misconfigured"
    ]
    message: str
    tool_count: int = 0
    reconnect_required: bool = False
    verification_tool: str | None = None


class CatalogToolTestRequest(BaseModel):
    tool_name: str = Field(min_length=1, max_length=256)
    arguments: dict[str, Any] = Field(default_factory=dict)


class CatalogToolTestResult(BaseModel):
    ok: bool
    output: str = ""
    message: str = ""


class SubagentPrefillResult(BaseModel):
    """Result of explicitly creating a deterministic specialist from one MCP.

    This is deliberately separate from connection creation: attaching a
    server changes available infrastructure, while adding a Deep Agent
    specialist changes routing topology and must remain an operator choice.
    """

    subagent_name: str
    already_exists: bool = False


class DomainCatalogConnectionUpsertRequest(BaseModel):
    catalog_entry_id: str = Field(min_length=1, max_length=128)
    connection_id: str | None = None
    """Set to update an existing connection row. Omitted (None) always
    creates a new connection — this is what lets a domain hold more than
    one connection to the same catalog entry."""
    connection_name: str = ""
    """Owner-facing label. Defaults to the catalog entry's display_name when
    left blank on create."""
    auth_type: str = Field(description="api_key | login_password | none")
    identifier: str = ""
    password: str = ""
    api_key: str = ""
    mcp_url: str = ""
    auth_url: str = ""
    """Required when auth_type is login_password."""
    enabled: bool | None = None
    """None = leave unchanged, matching disabled_tools' convention. False
    excludes the connection from the live registry without touching its
    saved credentials."""
    clear_password: bool = False
    clear_api_key: bool = False
    disabled_tools: list[str] | None = None
    """None = leave unchanged. A list (including empty) replaces the stored
    set wholesale — the caller always sends the full desired set, not a
    delta, matching how the Tools tab stages then flushes a complete list."""
