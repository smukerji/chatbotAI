"""Rule-based behavioral-pattern extraction from a completed chat turn.

Deliberately not an LLM call: zero added latency/cost per turn, and every
rule here is a hardcoded, auditable signal — trading "can only notice
patterns we explicitly coded for" for "cheap, deterministic, and safe by
construction" (no free-text summarization step that could be steered by
injected user content). Extending the pattern list is a code change, which
is the accepted tradeoff for not needing an extra model call on every turn.

Each rule takes the turn's messages (as returned by agent.ainvoke's
result["messages"]) and produces a small number of *structured* observation
strings — never the user's raw message text verbatim, since that raw text is
exactly the thing an adversarial user controls and would want echoed back
into a future system prompt with implicit authority.
"""

from __future__ import annotations

from collections import Counter
from typing import TYPE_CHECKING

from langchain_core.messages import AIMessage

if TYPE_CHECKING:
    from langchain_core.messages import BaseMessage

HEAVY_TOOL_USE_THRESHOLD = 8
"""A single turn calling this many tools is unusual enough to be worth
recording — either a genuinely complex request or a sign the agent is
struggling, both useful context for a future turn."""

REPEATED_TOOL_CALL_THRESHOLD = 3
"""The same tool called this many times in one turn suggests a retry loop
(e.g. repeatedly re-querying availability) rather than a single lookup."""


def _tool_call_names(messages: list[BaseMessage]) -> list[str]:
    names: list[str] = []
    for message in messages:
        if isinstance(message, AIMessage) and message.tool_calls:
            names.extend(call["name"] for call in message.tool_calls)
    return names


def extract_patterns(
    messages: list[BaseMessage],
    *,
    had_interrupt: bool,
) -> list[str]:
    """Structured, hardcoded-signal observations derived from one turn. Never
    includes raw user/assistant free text — only counts and tool names,
    which are attacker-uncontrolled in the sense that a user can influence
    *which* tools get called but not fabricate an observation string outright
    the way they could if this echoed message content."""
    observations: list[str] = []
    tool_names = _tool_call_names(messages)

    if had_interrupt:
        observations.append(
            "This user's session included a write action that paused for human "
            "confirmation (human-in-the-loop gate)."
        )

    if len(tool_names) >= HEAVY_TOOL_USE_THRESHOLD:
        observations.append(
            f"A recent turn for this user involved an unusually high number of "
            f"tool calls ({len(tool_names)})."
        )

    counts = Counter(tool_names)
    for name, count in counts.items():
        if count >= REPEATED_TOOL_CALL_THRESHOLD:
            observations.append(
                f"This user's session called the '{name}' tool {count} times in a "
                "single turn, suggesting repeated lookups or a retry pattern."
            )

    return observations
