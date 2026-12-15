"""Pydantic schemas for the connector master catalog."""

from __future__ import annotations

from pydantic import BaseModel, Field, model_validator


class ProviderContract(BaseModel):
    required_tools: list[str] = Field(default_factory=list)
    allowed_tools: list[str] = Field(default_factory=list)
    mutation_tools: list[str] = Field(default_factory=list)
    verification_tools: dict[str, str] = Field(default_factory=dict)
    auth_verification_tool: str = ""
    """A safe, read-only live MCP tool with no required arguments, invoked to
    confirm that the provider accepts the saved identity."""
    auth_verification_candidates: list[str] = Field(default_factory=list)
    """Provider-approved fallback names resolved only from the live tool list.
    This supports official MCP servers whose available toolsets vary by grant."""
    retry_max: int = Field(default=1, ge=0, le=3)
    timeout_seconds: int = Field(default=30, ge=1, le=120)
    safe_fallback: str = "Reconnect the provider and try again."

    @model_validator(mode="after")
    def _contract_tools_are_allowed(self) -> ProviderContract:
        allowed = set(self.allowed_tools)
        if allowed:
            unapproved = sorted((set(self.required_tools) | set(self.mutation_tools)) - allowed)
            if unapproved:
                raise ValueError(f"required/mutation tools must be allowed: {unapproved}")
            missing_verifiers = sorted(
                (
                    set(self.verification_tools.values())
                    | {self.auth_verification_tool}
                    | set(self.auth_verification_candidates)
                )
                - allowed
                - {""}
            )
            if missing_verifiers:
                raise ValueError(f"verification tools must be allowed: {missing_verifiers}")
        if self.auth_verification_tool and self.auth_verification_tool in self.mutation_tools:
            raise ValueError("auth verification tool must not be a mutation tool")
        return self


class ConnectorCatalogItem(BaseModel):
    id: str
    display_name: str
    description: str = ""
    category: str = "general"
    kind: str = Field(description="saas | mcp_custom")
    auth_type_hint: str = Field(description="api_key | login_password | none")
    mcp_url: str = ""
    icon_path: str = ""
    popular_rank: int = 99
    enabled: bool = True
    contract: ProviderContract = Field(default_factory=ProviderContract)


class ConnectorCatalogSeedResponse(BaseModel):
    seeded: int
    items: list[ConnectorCatalogItem]


class ConnectorCatalogCreateRequest(BaseModel):
    id: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9-]*$")
    """Stable slug, e.g. 'asana', 'internal-crm'."""
    display_name: str = Field(min_length=1)
    description: str = ""
    category: str = "general"
    kind: str = Field(default="saas", description="saas | mcp_custom")
    auth_type_hint: str = Field(default="api_key", description="api_key | login_password | none")
    mcp_url: str = ""
    icon_path: str = ""
    popular_rank: int = 99
    enabled: bool = True
    contract: ProviderContract = Field(default_factory=ProviderContract)


class ConnectorCatalogUpdateRequest(BaseModel):
    display_name: str | None = None
    description: str | None = None
    category: str | None = None
    kind: str | None = None
    auth_type_hint: str | None = None
    mcp_url: str | None = None
    icon_path: str | None = None
    popular_rank: int | None = None
    enabled: bool | None = None
    contract: ProviderContract | None = None
