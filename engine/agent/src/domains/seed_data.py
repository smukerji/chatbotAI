"""Seed definitions for POST /domain-admin/seed.

Intentionally empty in Torri: assistants are created from templates
(template_seed_data.py) by Business Owners, not from pre-built demo domains.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class SeedSubagent:
    name: str
    description: str
    system_prompt: str
    tools: list[str]
    interrupt_on: list[str] = field(default_factory=list)
    procedural_memory: bool = False


@dataclass
class SeedSkill:
    name: str
    description: str
    instructions: str


@dataclass
class SeedRule:
    name: str
    description: str
    condition: str
    action: str


@dataclass
class SeedDomain:
    name: str
    subagents: list[SeedSubagent]
    connector: str | None = None
    """None or 'builtin' = connector-free domain using inline tools only."""
    agent_mode: str = "multi_agent"
    prompt_profile: str = "generic"
    system_prompt: str = ""
    inline_tools: list[str] = field(default_factory=list)
    """Builtin tool names enabled for this domain (e.g. ['search_web'])."""
    skills: list[SeedSkill] = field(default_factory=list)
    rules: list[SeedRule] = field(default_factory=list)


SEED_DOMAINS: list[SeedDomain] = []
