"""Step-by-step timeline of one agent reply.

Built from what the streamed turn stored on the agent's ChatMessage
(``thinking_steps`` = delegations to specialists, ``tool_calls`` = every tool a
coordinator or specialist ran, both timestamped by api/chat/stream_state.py).
One shape for every consumer: the chat API response, the Torri app's reply
timeline and its live activity panel.
"""

from __future__ import annotations

from typing import Any

_MAX_TEXT = 4000  # long enough to keep a tool's JSON result parseable

# Internal scratch-space tools: noise in an owner-facing timeline.
_HIDDEN_TOOLS = {"write_todos", "ls", "read_file", "write_file", "edit_file", "glob", "grep"}


def _clip(value: Any) -> str:
    text = value if isinstance(value, str) else str(value)
    return text if len(text) <= _MAX_TEXT else text[: _MAX_TEXT - 1] + "…"


def build_timeline(
    thinking_steps: list[dict[str, Any]] | None, tool_calls: list[dict[str, Any]] | None
) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    for item in thinking_steps or []:
        steps.append(
            {
                "kind": "delegate",
                "agent": item.get("agent") or "coordinator",
                "specialist": item.get("subagentName"),
                "summary": _clip(item.get("thoughtText") or ""),
                "status": {"thinking": "running", "complete": "done"}.get(
                    str(item.get("status")), str(item.get("status") or "")
                ),
                "startedAt": item.get("startedAt"),
                "ms": item.get("ms"),
            }
        )
    for item in tool_calls or []:
        name = str(item.get("toolName") or "")
        if name == "task" or name in _HIDDEN_TOOLS:
            continue  # delegations come from thinking_steps
        status = str(item.get("status") or "")
        steps.append(
            {
                "kind": "tool",
                "agent": item.get("agent") or "coordinator",
                "tool": name,
                "input": item.get("inputArgs") or {},
                "status": {"success": "done"}.get(status, status),
                "output": _clip(item["outputResult"]) if item.get("outputResult") else None,
                "error": item.get("errorMessage"),
                "startedAt": item.get("startedAt"),
                "ms": item.get("ms"),
            }
        )
    steps.sort(key=lambda s: s.get("startedAt") or "")
    return steps
