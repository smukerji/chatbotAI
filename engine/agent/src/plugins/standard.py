"""The standard tool contract, loaded from config/standard_tools.yaml.

This is the fixed vocabulary every wrapper plugin maps onto. Because the names
are fixed, subagents/prompts/gating are authored once and reused by every
domain — see docs/standard-tools-rationale.md for how the catalog was derived
and what was deliberately excluded.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, Field, field_validator

_DEFAULT_CATALOG = Path(__file__).resolve().parent.parent.parent / "config" / "standard_tools.yaml"


class StandardArgument(BaseModel):
    """One argument of a standard tool."""

    type: str = "string"
    required: bool = False
    description: str
    """Mandatory. The agent discovers an argument's meaning only from its
    description; without one it guesses. The standard models the same
    discipline it enforces on wrappers' custom fields."""


class StandardTool(BaseModel):
    name: str
    tier: Literal["core", "optional"]
    summary: str = ""
    description: str
    arguments: dict[str, StandardArgument] = Field(default_factory=dict)
    returns: str = ""
    gated: bool = False
    """Default human-in-the-loop requirement. A wrapper may gate more, never
    less — see WrapperPluginDef.gated_tools."""

    @field_validator("arguments")
    @classmethod
    def _descriptions_present(cls, v: dict[str, StandardArgument]) -> dict[str, StandardArgument]:
        blank = sorted(n for n, a in v.items() if not a.description.strip())
        if blank:
            raise ValueError(f"standard arguments missing a description: {blank}")
        return v

    @property
    def required_arguments(self) -> list[str]:
        return sorted(n for n, a in self.arguments.items() if a.required)


class StandardCatalog(BaseModel):
    version: int
    tools: list[StandardTool]

    @field_validator("tools")
    @classmethod
    def _unique_names(cls, v: list[StandardTool]) -> list[StandardTool]:
        seen = sorted({t.name for t in v})
        if len(seen) != len(v):
            dupes = sorted({t.name for t in v if [x.name for x in v].count(t.name) > 1})
            raise ValueError(f"duplicate standard tool name(s): {dupes}")
        return v

    @property
    def names(self) -> list[str]:
        return [t.name for t in self.tools]

    @property
    def core_names(self) -> list[str]:
        """Every wrapper must map these, or it is not conformant."""
        return [t.name for t in self.tools if t.tier == "core"]

    @property
    def gated_names(self) -> list[str]:
        return [t.name for t in self.tools if t.gated]

    def get(self, name: str) -> StandardTool | None:
        return next((t for t in self.tools if t.name == name), None)


def parse_standard_catalog(text: str) -> StandardCatalog:
    raw: dict[str, Any] = yaml.safe_load(text) or {}
    return StandardCatalog.model_validate(raw)


@lru_cache
def get_standard_catalog(path: str | None = None) -> StandardCatalog:
    """Load and cache the catalog. Cached because it is read on every wrapper
    registration and conformance check, and it only changes on deploy."""
    return parse_standard_catalog(Path(path or _DEFAULT_CATALOG).read_text())
