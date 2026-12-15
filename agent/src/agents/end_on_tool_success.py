"""End a subagent's run when code can see that a named write has succeeded.

A deepagents subagent's answer to its caller is its last message. After DKL's Booking
Specialist writes a booking, that answer restates the tool result ("Booking created, id
4804...") and nobody reads it for anything the result did not already say. Measured on clinic
23 (docs/dkl-booking-turn-speedup-plan.md, section 2) that report is a whole model call, 3.0 to
6.3s of a 22.8 to 30.0s turn, spent writing 105 tokens.

`EndOnToolSuccessMiddleware` removes the call. Before each model call it looks at the tool
results the subagent has just received. If one of them is from a named tool, it asks a
`finisher` (a function of the run's messages) for the subagent's final text. A finisher that
returns text ends the run there, with that text as the last message, as if the model had
written it. A finisher that returns nothing, or raises, changes nothing and the model writes
its own report. Code can end a run early. It never hides a failure: the finisher is the one
place that decides what counts as a success, and every doubt is "nothing".

The hook ends the run with an `AIMessage` appended to the state, so the checkpoint holds the
same shape as when the model writes the last message: the tool results, then one final AI
message with no tool calls.

It reads only the subagent's own messages, which deepagents starts fresh for every delegation
(the task text is the first human message), so two delegations never see each other's results.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

import structlog
from langchain.agents.middleware import AgentMiddleware, hook_config
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage

log = structlog.get_logger(__name__)

EndFinisher = Callable[[Sequence[BaseMessage]], str | None]
"""Given every message of the subagent's run so far (the task first), returns the text to
end the run with, or None to let the model carry on. Raising is the same as None."""


def trailing_tool_results(messages: Sequence[BaseMessage]) -> list[ToolMessage]:
    """The tool results since the last AI message: what the subagent has just been handed, and
    the model has not yet seen."""
    results: list[ToolMessage] = []
    for message in reversed(messages):
        if isinstance(message, AIMessage):
            break
        if isinstance(message, ToolMessage):
            results.append(message)
    results.reverse()
    return results


class EndOnToolSuccessMiddleware(AgentMiddleware[Any, Any, Any]):
    """Jump to the end of the run, with the finisher's text as the final message, when a
    tool in `tool_names` has just returned and the finisher says the run is done."""

    def __init__(self, tool_names: Sequence[str], finisher: EndFinisher) -> None:
        super().__init__()
        self._tool_names = frozenset(tool_names)
        self._finisher = finisher

    @hook_config(can_jump_to=["end"])
    def before_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:  # noqa: ARG002
        return self._end(state)

    @hook_config(can_jump_to=["end"])
    async def abefore_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:  # noqa: ARG002
        return self._end(state)

    def _end(self, state: Any) -> dict[str, Any] | None:
        messages: Sequence[BaseMessage] = state.get("messages") or []
        if not any(result.name in self._tool_names for result in trailing_tool_results(messages)):
            return None
        try:
            text = self._finisher(messages)
        except Exception:
            log.exception("end_on_tool_success_finisher_failed", tools=sorted(self._tool_names))
            return None
        if not text:
            return None
        return {"jump_to": "end", "messages": [AIMessage(content=text)]}
