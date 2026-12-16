"""Provider-neutral validation for the LangChain tool-message protocol.

Every tool-capable provider eventually receives the same LangChain message
shape: an ``AIMessage`` containing tool calls must be followed by exactly one
``ToolMessage`` for each call. Provider SDKs surface that invariant with
different errors (or, worse, silently produce unusable history), so enforce it
before a model adapter sees the transcript.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, cast

import structlog
from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain_core.messages import AIMessage, ToolMessage

log = structlog.get_logger(__name__)


def flatten_message_history(messages: Sequence[Any]) -> list[Any]:
    """Flatten the legacy nested-list shape some checkpoint stores restore."""
    flattened: list[Any] = []
    for message in messages:
        if isinstance(message, (list, tuple)):
            flattened.extend(flatten_message_history(list(message)))
        else:
            flattened.append(message)
    return flattened


def message_tool_calls(message: Any) -> list[dict[str, Any]]:
    """Read normalized and provider-raw tool calls without provider branching."""
    if isinstance(message, AIMessage):
        return [dict(call) for call in message.tool_calls]
    if not isinstance(message, Mapping):
        return []

    raw_calls = message.get("tool_calls")
    if not raw_calls:
        additional = message.get("additional_kwargs")
        raw_calls = additional.get("tool_calls") if isinstance(additional, Mapping) else []
    if not isinstance(raw_calls, list):
        return []

    calls: list[dict[str, Any]] = []
    for raw_call in raw_calls:
        if not isinstance(raw_call, Mapping):
            continue
        call_id = raw_call.get("id")
        name = raw_call.get("name")
        function = raw_call.get("function")
        if not name and isinstance(function, Mapping):
            name = function.get("name")
        if call_id and name:
            calls.append({"id": str(call_id), "name": str(name), "args": raw_call.get("args", {})})
    return calls


def message_tool_result_id(message: Any) -> str | None:
    if isinstance(message, ToolMessage):
        return str(message.tool_call_id)
    if not isinstance(message, Mapping):
        return None
    role = message.get("role") or message.get("type")
    tool_call_id = message.get("tool_call_id")
    if tool_call_id and role in {"tool", "ToolMessage"}:
        return str(tool_call_id)
    return None


def unresolved_tool_calls(messages: Sequence[Any]) -> list[dict[str, Any]]:
    """Return calls that have no result anywhere in a restored transcript."""
    pending: dict[str, dict[str, Any]] = {}
    for message in flatten_message_history(messages):
        for call in message_tool_calls(message):
            call_id = call.get("id")
            if call_id:
                pending[str(call_id)] = call
        if tool_call_id := message_tool_result_id(message):
            pending.pop(tool_call_id, None)
    return list(pending.values())


def interrupted_tool_call_message(call: Mapping[str, Any]) -> ToolMessage:
    """Return the only safe synthetic result for an interrupted tool call."""
    return ToolMessage(
        content=(
            "This action did not complete because its previous run was interrupted. "
            "Do not assume it was applied; verify the current state before retrying."
        ),
        tool_call_id=str(call["id"]),
        name=str(call.get("name", "tool")),
        status="error",
    )


def normalize_tool_transcript(messages: Sequence[Any]) -> tuple[list[Any], list[str]]:
    """Make a model request safe without pretending incomplete calls succeeded.

    A model sees only the returned message list. Missing results are inserted
    immediately before the next non-tool message, which is the ordering tool
    adapters expect. Orphaned or duplicate tool results are omitted from the
    *provider request* because they are invalid without a corresponding call.
    The checkpoint itself is left untouched here; ``before_model`` persists a
    correction when an unfinished call is the current state tail.
    """
    normalized: list[Any] = []
    pending: dict[str, dict[str, Any]] = {}
    repairs: list[str] = []

    def close_pending() -> None:
        for call_id, call in list(pending.items()):
            normalized.append(interrupted_tool_call_message(call))
            repairs.append(call_id)
        pending.clear()

    for message in flatten_message_history(messages):
        calls = message_tool_calls(message)
        result_id = message_tool_result_id(message)

        if calls:
            # A new assistant message cannot begin until the previous tool
            # request/response batch has been closed.
            if pending:
                close_pending()
            normalized.append(message)
            pending = {str(call["id"]): call for call in calls if call.get("id")}
            continue

        if result_id is not None:
            if result_id not in pending:
                # This is either duplicated or detached from its original
                # assistant message. Do not send an invalid orphan to a model.
                continue
            normalized.append(message)
            pending.pop(result_id, None)
            continue

        if pending:
            close_pending()
        normalized.append(message)

    if pending:
        close_pending()
    return normalized, repairs


def tail_unresolved_tool_calls(messages: Sequence[Any]) -> list[dict[str, Any]]:
    """Return unfinished calls only when they are the current state tail.

    Appending ToolMessages is safe only in this form: it preserves the required
    adjacency in persisted state. Older malformed checkpoints are normalized
    ephemerally for the provider request instead of rewriting conversation
    history out of order.
    """
    flattened = flatten_message_history(messages)
    if not flattened:
        return []

    last_call_index = -1
    pending: dict[str, dict[str, Any]] = {}
    for index, message in enumerate(flattened):
        calls = message_tool_calls(message)
        if calls:
            pending = {str(call["id"]): call for call in calls if call.get("id")}
            last_call_index = index
            continue
        result_id = message_tool_result_id(message)
        if result_id is not None and result_id in pending:
            pending.pop(result_id, None)
            continue
        if pending:
            # A non-tool message follows the tool call, so appending a result
            # would not repair the persisted ordering.
            return []
    return list(pending.values()) if last_call_index >= 0 else []


class ToolTranscriptIntegrityMiddleware(AgentMiddleware[Any, Any, Any]):
    """Canonicalize tool history before every model call for every provider.

    The middleware is installed in the shared agent stack, so it covers the
    root agent and all Deep Agent subagents. It works on LangChain's canonical
    messages instead of provider error messages or SDK internals.
    """

    def before_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:  # noqa: ARG002
        calls = tail_unresolved_tool_calls((state or {}).get("messages", []))
        if not calls:
            return None
        log.warning("tool_transcript_tail_repaired", tool_call_count=len(calls))
        return {"messages": [interrupted_tool_call_message(call) for call in calls]}

    def wrap_model_call(self, request: ModelRequest[Any], handler: Any) -> ModelResponse[Any]:
        return cast("ModelResponse[Any]", handler(self._normalized_request(request)))

    async def awrap_model_call(
        self, request: ModelRequest[Any], handler: Any
    ) -> ModelResponse[Any]:
        return cast("ModelResponse[Any]", await handler(self._normalized_request(request)))

    @staticmethod
    def _normalized_request(request: ModelRequest[Any]) -> ModelRequest[Any]:
        messages, repairs = normalize_tool_transcript(request.messages)
        if not repairs and len(messages) == len(request.messages):
            return request
        log.warning("tool_transcript_request_normalized", repaired_tool_call_count=len(repairs))
        return request.override(messages=messages)
