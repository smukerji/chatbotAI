"""Let code, not the model, hand a subagent's tool results back to its caller.

A deepagents subagent's answer to its caller is its last message: the `task` tool
returns that text as the caller's tool result. When that answer is mostly the
output of a tool the subagent just read -- DKL's availability specialist retyping
the `id=HH:MM` slot table its lookup already returned -- the model spends most of
the turn copying. Measured on clinic 23 (docs/dkl-timing-baseline-results.md, D2):
the final report was 950-1,700 output tokens, 8-11s of a 27s turn, and a copy
step the model can get wrong (issue #141).

`AttachToolResultsMiddleware` removes the copy. The subagent's prompt asks for a
short note instead of a list, and when the model has written that note the
middleware appends the exact text of the named tools' results beneath it, taken
from the subagent's own message history. By default nothing is parsed or
reformatted: a result goes through as the string the model itself was shown.

A table that is large (a whole week of a clinic's slots is 16k tokens) is then read
by the caller on every later call, for as long as the Thread lives. A subagent can
therefore also be given a `select`: code that is shown the delegation and the results
and returns only the part the caller needs (src/domains/dkl/availability_offers.py).
It is code, never the model, so every id that survives is one the tool returned.

Two things keep that true when the model does not follow its prompt (live runs on
2026-10-27: a task from the Orchestrator asking for "the === Tool results block" made
`gpt-4.1` retype the whole table anyway, 2,012 tokens and 12s, with slot ranges it
invented in one run). The model's note is cleaned of anything shaped like slot data
before the results go under it, so the Orchestrator never reads an id the model typed.
And the model call that follows the named tools' results, which is the one that writes
the note, is limited to `NOTE_TOKEN_LIMIT` output tokens, so a model that ignores the
prompt costs a few seconds rather than ten.

The middleware reads only `request.messages`, which deepagents starts fresh for
every delegation (`HumanMessage(description)`), so two delegations in one turn,
or in parallel, never see each other's results. It changes the message before
LangGraph writes it, so the checkpoint holds one final message (the note and the
attached results together), not a note followed by a replacement.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast

import structlog
from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

log = structlog.get_logger(__name__)

ATTACHED_RESULTS_MARKER = (
    "=== Tool results (attached by the system, ids exactly as the tools returned them) ==="
)
"""The line that opens the attached block. Anything that reads a subagent's final
message for the attached results (scripts/check_dkl_slot_ids.py) looks for this. It
promises the ids, not the whole result: a `select` (below) may attach only some of
the openings a lookup returned."""

NOTE_TOKEN_LIMIT = 300
"""Output tokens allowed on the call after a named tool's result. A short note is about
110 tokens; the parallel lookups that come before it, six calls at about 70 tokens each, are
not limited because they follow a different tool's result (the doctor roster)."""

# What the note must not carry: the heading the model writes to imitate the attached block,
# a `<slot id>=<HH:MM>` pair, or the field name the old report was labelled with.
_BLOCK_HEADING = re.compile(r"^\s*[*_#>\- ]*={3,}")
_SLOT_PAIR = re.compile(r"\b\d+=\d{1,2}:\d{2}\b")
_SLOT_LABEL = "clinicCalendarSlotIds"

# dynamic_tools.py hands a recoverable tool failure back as an ordinary result
# string that starts like this; it is not data, so it is never attached.
_ERROR_PREFIX = "Error:"


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            block if isinstance(block, str) else str(block.get("text", ""))
            for block in content
            if isinstance(block, (str, dict))
        )
    return ""


def _args_by_call_id(messages: Sequence[BaseMessage]) -> dict[str, dict[str, Any]]:
    return {
        str(call["id"]): dict(call.get("args") or {})
        for message in messages
        if isinstance(message, AIMessage)
        for call in message.tool_calls
        if call.get("id")
    }


@dataclass(frozen=True)
class ToolResult:
    """One successful call to a named tool: the arguments it was made with (None when the
    message history no longer holds the call) and the result text the model was shown."""

    tool: str
    args: dict[str, Any] | None
    text: str

    @property
    def header(self) -> str:
        if self.args is None:
            return self.tool
        return f"{self.tool} {json.dumps(self.args, sort_keys=True, separators=(',', ':'))}"

    @property
    def block(self) -> str:
        return f"{self.header}\n{self.text}"


AttachSelector = Callable[[str, list[ToolResult]], list[str]]
"""Chooses what goes under the marker. Given the task the subagent was delegated (the
first human message, where its caller states what to search for and what it prefers) and
the results of its lookups, it returns the blocks to attach, in order. Raising, or
returning nothing, attaches every result as it was returned: a selector can shrink what
the caller reads, never lose a result it could not read."""


def attached_results(
    messages: Sequence[BaseMessage], tool_names: Iterable[str]
) -> list[ToolResult]:
    """Every distinct successful call to one of `tool_names`, in the order the calls were
    made. The arguments say what was asked, which matters most for an empty result (which
    dates had no openings). Identical call and result pairs are listed once."""
    wanted = frozenset(tool_names)
    args_by_call = _args_by_call_id(messages)
    results: list[ToolResult] = []
    for message in messages:
        if not isinstance(message, ToolMessage) or message.name not in wanted:
            continue
        if message.status == "error":
            continue
        text = _text(message.content).strip()
        if not text or text.startswith(_ERROR_PREFIX):
            continue
        result = ToolResult(message.name, args_by_call.get(str(message.tool_call_id)), text)
        if result not in results:
            results.append(result)
    return results


def attached_blocks(messages: Sequence[BaseMessage], tool_names: Iterable[str]) -> list[str]:
    """One `<tool name> <arguments as JSON>` line plus the result text, per result of
    `attached_results`."""
    return [result.block for result in attached_results(messages, tool_names)]


def _task_text(messages: Sequence[BaseMessage]) -> str:
    """The delegation: deepagents starts every subagent run with it as the first human message."""
    first = next((m for m in messages if isinstance(m, HumanMessage)), None)
    return "" if first is None else _text(first.content)


def clean_note(text: str) -> str:
    """`text` without anything a model typed that looks like slot data: everything from a
    line that opens with `===` (its imitation of the attached block's heading), and any
    other line holding an `id=HH:MM` pair or the `clinicCalendarSlotIds` label. The attached
    results are the only slot data the Orchestrator should read."""
    kept: list[str] = []
    for line in text.splitlines():
        if _BLOCK_HEADING.match(line):
            break
        if _SLOT_PAIR.search(line) or _SLOT_LABEL in line:
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def _with_tail(content: Any, tail: str) -> Any:
    if isinstance(content, list):
        return [*content, {"type": "text", "text": tail}]
    text = clean_note(content) if isinstance(content, str) else ""
    return f"{text}\n\n{tail}" if text else tail


class AttachToolResultsMiddleware(AgentMiddleware[Any, Any, Any]):
    """Append the named tools' results to the subagent's final message.

    The final message is the model response with no tool calls. A response that
    still calls tools is left alone, and so is a final message when none of the
    named tools returned a result worth attaching."""

    def __init__(
        self,
        tool_names: Iterable[str],
        *,
        note_token_limit: int = NOTE_TOKEN_LIMIT,
        select: AttachSelector | None = None,
    ) -> None:
        super().__init__()
        self._tool_names = frozenset(tool_names)
        self._note_token_limit = note_token_limit
        self._select = select

    def wrap_model_call(self, request: ModelRequest[Any], handler: Any) -> ModelResponse[Any]:
        return self._attach(request, handler(self._limited(request)))

    async def awrap_model_call(
        self, request: ModelRequest[Any], handler: Any
    ) -> ModelResponse[Any]:
        return self._attach(request, await handler(self._limited(request)))

    def _limited(self, request: ModelRequest[Any]) -> ModelRequest[Any]:
        """Every call once a named tool's result is in the run's messages is limited: the one
        that writes the note, or, rarely, one that asks for one more lookup, which fits well
        inside the limit. Not only the call right after the result: the clinic-info Subagent
        calls its searches together with `get_clinic_detail` and an identity lookup, so the
        result of a named tool is not always the last message, and a second round of lookups
        can follow it. The calls before the first named result (the doctor roster, then six
        parallel lookups) are never limited."""
        if not any(
            isinstance(message, ToolMessage) and message.name in self._tool_names
            for message in request.messages
        ):
            return request
        return request.override(
            model_settings={**request.model_settings, "max_tokens": self._note_token_limit}
        )

    def _attach(self, request: ModelRequest[Any], response: Any) -> ModelResponse[Any]:
        # Anything but a plain ModelResponse (an AIMessage, an ExtendedModelResponse
        # carrying a Command) is not something this can rewrite safely.
        if not isinstance(response, ModelResponse):
            return cast("ModelResponse[Any]", response)
        final_index = next(
            (
                index
                for index in range(len(response.result) - 1, -1, -1)
                if isinstance(response.result[index], AIMessage)
            ),
            None,
        )
        if final_index is None:
            return response
        final = cast("AIMessage", response.result[final_index])
        if final.tool_calls or final.invalid_tool_calls:
            return response
        if ATTACHED_RESULTS_MARKER in _text(final.content):
            return response
        results = attached_results(request.messages, self._tool_names)
        if not results:
            return response
        blocks = self._blocks(request, results)
        tail = "\n\n".join([ATTACHED_RESULTS_MARKER, *blocks])
        result = list(response.result)
        result[final_index] = final.model_copy(update={"content": _with_tail(final.content, tail)})
        usage: dict[str, Any] = dict(final.usage_metadata or {})
        log.info(
            "tool_results_attached",
            tools=sorted(self._tool_names),
            blocks=len(blocks),
            attached_chars=len(tail),
            note_chars=len(_text(final.content)),
            note_output_tokens=usage.get("output_tokens"),
        )
        return ModelResponse(result=result, structured_response=response.structured_response)

    def _blocks(self, request: ModelRequest[Any], results: list[ToolResult]) -> list[str]:
        """What goes under the marker: whatever the selector chose, or every result. A
        selector that fails or chooses nothing is never a reason to send the caller less
        than it would have had without one."""
        everything = [result.block for result in results]
        if self._select is None:
            return everything
        try:
            chosen = self._select(_task_text(request.messages), results)
        except Exception:
            log.exception("attach_selector_failed", tools=sorted(self._tool_names))
            return everything
        return chosen or everything
