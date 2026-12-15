"""Provider-owned capability contracts for MCP catalog entries."""

from __future__ import annotations

from typing import Any


class ProviderContractError(ValueError):
    """The connected server cannot satisfy its catalog contract."""


def validate_provider_contract(contract: dict[str, Any], tools: list[dict[str, Any]]) -> None:
    """Fail closed when a connected server lacks required catalog capabilities."""
    names = {str(tool["name"]) for tool in tools if tool.get("name")}
    required = set(contract.get("required_tools", []))
    allowed = set(contract.get("allowed_tools", []))
    missing = sorted(required - names)
    if missing:
        raise ProviderContractError(f"server is missing required tool(s): {missing}")
    if allowed and not names.intersection(allowed):
        raise ProviderContractError("server exposes none of the provider contract's allowed tools")
    auth_verification_tool = str(contract.get("auth_verification_tool") or "")
    if auth_verification_tool and auth_verification_tool not in names:
        raise ProviderContractError("server is missing the configured auth verification tool")


def auth_verification_tool(contract: dict[str, Any], tools: list[dict[str, Any]]) -> str:
    """Resolve the provider-selected safe verification tool from live schema."""
    configured = str(contract.get("auth_verification_tool") or "")
    candidates = [str(name) for name in contract.get("auth_verification_candidates", []) if name]
    if not configured and not candidates:
        raise ProviderContractError(
            "provider contract does not define auth verification candidates"
        )

    by_name = {str(tool.get("name")): tool for tool in tools if tool.get("name")}
    mutations = set(contract.get("mutation_tools", []))
    if configured:
        tool = by_name.get(configured)
        if tool is None:
            raise ProviderContractError("server is missing the configured auth verification tool")
        if configured in mutations:
            raise ProviderContractError("auth verification tool must not be a mutation tool")
        input_schema = tool.get("inputSchema") or tool.get("input_schema") or {}
        required = input_schema.get("required", []) if isinstance(input_schema, dict) else []
        if required:
            raise ProviderContractError("auth verification tool must not require arguments")
        return configured

    for name in candidates:
        tool = by_name.get(name)
        if tool is None or name in mutations:
            continue
        input_schema = tool.get("inputSchema") or tool.get("input_schema") or {}
        required = input_schema.get("required", []) if isinstance(input_schema, dict) else []
        if not required:
            return name

    raise ProviderContractError(
        "server exposes none of the provider-approved auth verification tools"
    )


def contract_tools(contract: dict[str, Any], tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return the contract-approved live tools, never names invented by config."""
    allowed = set(contract.get("allowed_tools", []))
    return [tool for tool in tools if not allowed or tool.get("name") in allowed]
