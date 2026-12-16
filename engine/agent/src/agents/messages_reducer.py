"""Patched messages delta reducer for deepagents' DeltaChannel.

langgraph-checkpoint-redis serializes `_DeltaSnapshot` message snapshots through
JSON/orjson in a way that drops the NamedTuple wrapper on load — a snapshot of
`[HumanMessage, ...]` round-trips as `[[HumanMessage, ...]]`. deepagents'
`_messages_delta_reducer` then treats that inner list as a single message-like
and `convert_to_messages` fails with "too many values to unpack".

Install via `install_deepagents_messages_reducer_patch()` before
`create_deep_agent` is imported (see builder.py).
"""

from __future__ import annotations

from typing import Any, cast

from langchain_core.messages import (
    AnyMessage,
    BaseMessage,
    RemoveMessage,
    convert_to_messages,
)
from langgraph.graph.message import REMOVE_ALL_MESSAGES


def _looks_like_message_batch(seq: list[Any]) -> bool:
    if not seq:
        return False
    first = seq[0]
    if isinstance(first, BaseMessage):
        return True
    if isinstance(first, dict):
        return True
    if isinstance(first, str):
        return True
    return isinstance(first, (list, tuple)) and len(first) == 2


def _unwrap_nested_message_batch(items: list[Any] | None) -> list[Any] | None:
    """Undo one spurious list wrapper from serde-restored DeltaChannel snapshots."""
    if not items:
        return items
    if len(items) == 1 and isinstance(items[0], list) and _looks_like_message_batch(items[0]):
        return items[0]
    return items


def _flatten_writes(writes: list[list[AnyMessage]]) -> list[Any]:
    flat: list[Any] = []
    for w in writes:
        batch = _unwrap_nested_message_batch(w) if isinstance(w, list) else w
        if isinstance(batch, list):
            flat.extend(batch)
        else:
            flat.append(batch)
    return flat


def messages_delta_reducer(
    state: list[AnyMessage] | None, writes: list[list[AnyMessage]]
) -> list[AnyMessage]:
    """Batch reducer compatible with deepagents' DeltaChannel on `messages`."""
    flat = _flatten_writes(writes)
    normalized_state = _unwrap_nested_message_batch(list(state) if state else None)
    state_msgs = (
        normalized_state
        if normalized_state and isinstance(normalized_state[0], BaseMessage)
        else cast("list[AnyMessage]", convert_to_messages(normalized_state or []))
    )
    msgs = cast("list[AnyMessage]", convert_to_messages(flat))

    remove_all_idx = None
    for idx, m in enumerate(msgs):
        if isinstance(m, RemoveMessage) and m.id == REMOVE_ALL_MESSAGES:
            remove_all_idx = idx
    if remove_all_idx is not None:
        state_msgs = []
        msgs = msgs[remove_all_idx + 1 :]

    result: list[AnyMessage | None] = []
    index: dict[str, int] = {}
    for m in state_msgs:
        if m.id is not None:
            index[m.id] = len(result)
        result.append(m)
    for msg in msgs:
        mid = msg.id
        if mid is None:
            result.append(msg)
        elif isinstance(msg, RemoveMessage):
            if mid in index:
                result[index[mid]] = None
                del index[mid]
        elif mid in index:
            result[index[mid]] = msg
        else:
            index[mid] = len(result)
            result.append(msg)
    return [m for m in result if m is not None]


def _patch_deep_agent_state_channel() -> None:
    """Re-bind DeepAgentState's DeltaChannel after deepagents.graph loaded."""
    import sys
    import typing
    from typing import get_args

    if "deepagents.graph" not in sys.modules:
        return

    from deepagents.graph import DeepAgentState

    hints = typing.get_type_hints(DeepAgentState, include_extras=True)
    messages_ann = hints.get("messages")
    if messages_ann is None:
        return

    outer_args = get_args(messages_ann)
    if not outer_args:
        return

    inner_args = get_args(outer_args[0])
    if len(inner_args) < 2:
        return

    channel = inner_args[1]
    channel.reducer = messages_delta_reducer


def install_deepagents_messages_reducer_patch() -> None:
    """Replace deepagents' messages reducer on the module and DeepAgentState.

    Importing ``deepagents._messages_reducer`` loads ``deepagents/__init__.py``,
    which imports ``deepagents.graph`` and binds ``DeltaChannel(_messages_delta_reducer)``
    at class definition time — before we can swap the module attribute. Patch the
    live channel instance too so checkpoint replay uses the serde-safe reducer.
    """
    import deepagents._messages_reducer as reducer_mod

    reducer_mod._messages_delta_reducer = messages_delta_reducer
    _patch_deep_agent_state_channel()
