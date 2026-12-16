"""Platform "Common tools" agent — attached to every multi-agent domain by
default so builtin utilities (datetime, web search, HTTP, summarize) live on
one specialist instead of being copied onto every domain subagent.

Admins can disable it per domain from Studio; react-mode domains keep the
same flag and simply drop opt-in builtins from the single agent.
"""

from __future__ import annotations

from src.domains.schema import SubagentDef
from src.tools.builtins import BUILTIN_TOOLS
from src.tools.policy import ALWAYS_ON_TOOL_NAMES

COMMON_AGENT_NAME = "common-tools-agent"

# Opt-in catalog names provisioned onto new domains by default.
DEFAULT_COMMON_TOOLS: list[str] = [
    name for name in BUILTIN_TOOLS if name not in ALWAYS_ON_TOOL_NAMES
]

COMMON_AGENT_DESCRIPTION = (
    "Shared utility agent for common built-in tools: current date/time, "
    "web search, approved HTTP calls, and text summarization. "
    "Delegate here for general lookup and utility work that is not "
    "specific to this domain's business tools."
)

COMMON_AGENT_SYSTEM_PROMPT = """\
You are the Common Tools agent for this domain.

Your job is to handle general utility requests using only your built-in tools:
current date/time, web search, approved HTTP/API calls, and text summarization.

Rules:
1. Prefer tools over guessing when facts may change (time, web results, HTTP data).
2. Never invent URLs, search results, or HTTP responses.
3. Stay within utility work — do not claim domain-specific business capabilities.
4. Return concise, factual answers the orchestrator can relay to the user.
"""


def common_agent_def() -> SubagentDef:
    """Canonical subagent definition injected at ensure_ready() time."""
    return SubagentDef(
        name=COMMON_AGENT_NAME,
        description=COMMON_AGENT_DESCRIPTION,
        system_prompt=COMMON_AGENT_SYSTEM_PROMPT,
        tools=[],  # resolved live via resolve_inline_tools
        interrupt_on=[],
        procedural_memory=False,
    )


def default_inline_tools_for_new_domain(requested: list[str] | None) -> list[str]:
    """If the create payload omits tools, seed the full common opt-in set."""
    if requested:
        return list(dict.fromkeys(requested))
    return list(DEFAULT_COMMON_TOOLS)
