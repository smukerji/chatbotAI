"""Pydantic schemas for the propose-subagent-grouping endpoint — used by the
new-domain wizard to pre-fill its subagent step from a connector's live
tools, before any DomainCatalogConnection row necessarily exists.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator


class ProposeSubagentGroupingRequest(BaseModel):
    """Exactly one of two sources must be given:

    - An already-registered connector: `connector_name`, the same key
      GET /connectors/{name}/tools already resolves — covers both a plain
      managed Connector and a DomainCatalogConnection, since both register
      into the same ConnectorRegistry under their own name (the wizard's
      "pick from existing connectors" case).
    - A fresh draft: `catalog_entry_id` plus enough auth to reach the live
      server, with no persisted row yet (the wizard's "Browse and connect"
      case, before the domain — and the connection — exist).
    """

    domain: str | None = None
    """Optional even for connector_name: only used for existing-name dedup
    against a real domain's current subagents. A brand-new domain (the
    wizard's own case) has none yet, so omitting it is normal, not partial
    input — unlike the old connection_id-based design, domain is never
    required to resolve tools here."""
    connector_name: str | None = None

    catalog_entry_id: str | None = None
    mcp_url: str = ""
    auth_type: str = "api_key"
    identifier: str = ""
    password: str = ""
    api_key: str = ""
    auth_url: str = ""

    @model_validator(mode="after")
    def _exactly_one_source(self) -> ProposeSubagentGroupingRequest:
        via_connector = bool(self.connector_name)
        via_draft = bool(self.catalog_entry_id)
        if via_connector == via_draft:
            raise ValueError("give exactly one of connector_name or catalog_entry_id")
        return self


class SuggestedSubagentGroupOut(BaseModel):
    name: str
    description: str
    system_prompt: str
    tools: list[str]
    destructive_tools: list[str] = Field(default_factory=list)
    """Subset of `tools` flagged destructive/hard-to-undo — the wizard
    defaults these into the generated subagent's interrupt_on (still
    editable) so risky tools don't ship with human-in-the-loop silently off."""


class ProposeSubagentGroupingResponse(BaseModel):
    """A proposal, not saved subagents — the wizard fills its subagent step
    with this and the user edits/adds/removes before the domain is created.
    Nothing here is persisted by this endpoint."""

    resolved_via: Literal["connector", "draft"]
    connector_name: str
    """Echoes the request's connector_name (Case 1) or the newly-resolved
    catalog registry name that would apply post-connect (Case 2) — the
    identity the caller asked about, regardless of which path resolved it."""
    catalog_entry_id: str | None = None
    """Set only when resolved through a catalog entry (Case 2, always; Case
    1 only if that registered connector happens to be a catalog connection).
    None for a plain managed Connector, which has no catalog entry."""
    display_name: str
    groups: list[SuggestedSubagentGroupOut]
    uncovered_tools: list[str] = Field(default_factory=list)
    """Tools no proposed group claimed — surfaced explicitly rather than
    silently dropped, so the wizard can offer them as an extra editable
    group instead of losing the capability."""
