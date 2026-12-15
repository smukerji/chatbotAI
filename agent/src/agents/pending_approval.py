"""What the Orchestrator is told when a new patient message supersedes a pending
approval (issue #122).

deepagents' `PatchToolCallsMiddleware` already closes the cancelled `task` call
with "was cancelled - another message came in before it could be completed", but
that text names neither the booking nor the patient and never asks the model to
say anything. This note carries the facts; the wording of what the patient reads
stays the model's, in the patient's own language.

`pending_customer_requests` is the read side, for a caller with no turn to run
(issue #136's `/new`): what is a thread paused on, by the patient's own request.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from src.memory.procedure_tools import PROPOSE_PROCEDURE_UPDATE_TOOL

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from langgraph.checkpoint.base import BaseCheckpointSaver

# The channel LangGraph writes a paused run's `Interrupt`s to. langgraph.constants'
# own `INTERRUPT` is deprecated and private since 1.0, and this repo already reads the
# same key off a run's result (`result["__interrupt__"]`, turn.py and streaming.py).
_INTERRUPT_CHANNEL = "__interrupt__"


def customer_requested_names(action_requests: Iterable[Mapping[str, Any]]) -> list[str]:
    """Tool names of the pending actions the patient asked for.

    A pending `propose_procedure_update` is an internal proposal the patient never
    saw, so it is left out: there is nothing of theirs to report."""
    return [
        str(request.get("name", "tool"))
        for request in action_requests
        if request.get("name") != PROPOSE_PROCEDURE_UPDATE_TOOL
    ]


async def pending_customer_requests(
    checkpointer: BaseCheckpointSaver[str], session_id: str
) -> list[str]:
    """Names of the patient's own requests the thread `session_id` is paused on
    (empty: not paused, never ran, or paused only on an internal proposal).

    Reads the thread's latest checkpoint and runs nothing. It does not go through a
    compiled agent: `AgentRuntime.get_agent` rebuilds the domain plugin's shared
    subagent state whenever its arguments differ from the last call's, and a pause is
    recorded in the checkpoint whatever agent wrote it.
    tests/features/dkl_agent/new_thread/test_pending_requests.py pins that this reads
    the same pause `agent.aget_state(...).interrupts` does, on a real graph."""
    checkpoint = await checkpointer.aget_tuple({"configurable": {"thread_id": session_id}})
    requests: list[Mapping[str, Any]] = []
    for _task_id, channel, written in (checkpoint.pending_writes if checkpoint else None) or ():
        if channel != _INTERRUPT_CHANNEL:
            continue
        for interrupt in written if isinstance(written, list | tuple) else [written]:
            value = getattr(interrupt, "value", interrupt)
            if isinstance(value, dict):
                requests.extend(value.get("action_requests", []))
    return customer_requested_names(requests)


def superseded_action_note(action_requests: Iterable[Mapping[str, Any]]) -> str | None:
    """Return the note for the Orchestrator, or `None` when there is nothing the
    patient asked for to report.

    Only tool names go in: arguments can carry patient data and the model already
    has them in the cancelled call."""
    names = customer_requested_names(action_requests)
    if not names:
        return None
    return (
        "<pending_action_cancelled>\n"
        "The patient sent a new message while an earlier request of theirs was still "
        f"waiting for approval ({', '.join(names)}). That request has been cancelled and "
        "was NOT carried out: nothing was created, changed or deleted.\n"
        "Tell the patient, in the language they are writing in, that it was cancelled and "
        "not done. If their new message asks for the same thing again, handle it as a fresh "
        "request; otherwise answer the new message.\n"
        "</pending_action_cancelled>"
    )
