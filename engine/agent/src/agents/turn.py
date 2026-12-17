"""One chat turn's execution logic, shared by both the plain-JSON and SSE
response paths in src/api/routes/chat.py — the turn itself (build input,
invoke/stream, extract reply/content-blocks/behavioral-memory) is identical
either way; only how the result gets back to the client differs.
"""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import structlog
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langgraph.types import Command

from src.agents.content import display_text
from src.agents.content_extraction import extract_content_blocks
from src.agents.pending_approval import superseded_action_note
from src.agents.stale_context import stale_context_note
from src.agents.tool_transcript import (
    interrupted_tool_call_message as _interrupted_tool_call_message,
)
from src.agents.tool_transcript import unresolved_tool_calls as _unresolved_tool_calls
from src.connectors.dynamic_tools import reset_turn_tool_cache, set_token_vault_context
from src.core.observability import langgraph_invoke_config, set_turn_trace_context
from src.memory.behavior_rules import extract_patterns
from src.memory.behavioral import add_observation, format_observations_for_prompt, list_observations

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from langchain_core.messages import BaseMessage
    from langgraph.store.base import BaseStore

    from src.agents.runtime import AgentRuntime
    from src.schemas.chat import ChatRequest
    from src.schemas.content_blocks import ContentBlock

    ReplyScanCheck = Callable[[str], Awaitable[str]]

log = structlog.get_logger(__name__)

# Turn-scoped hook letting a domain scan/replace the fully-composed reply
# immediately before it is handed back to any response path -- e.g. DKL's
# guardrail-judge reply-scan backstop (issue #72), the last of three
# structural block-guardrail enforcement layers (the other two are
# dynamic_tools.py's _catalog_result_filter/_write_preflight_check; all
# three are captured once per turn by domains/dkl/live_overlay.py's
# dkl_overlay()). finalize_turn() below is the one place every DKL response
# path -- synchronous (service.py), streaming, and the debug/test harness
# (both of the latter via streaming.py's stream_turn, which itself calls
# finalize_turn) -- already funnels through, so registering the hook here
# makes it one shared checkpoint rather than a per-path implementation.
# None (the default, and every domain that never calls set_reply_scan_check)
# leaves the reply untouched, same generic-infra shape as dynamic_tools.py's
# two sibling hooks. Unlike those two, a hook registered here is expected to
# fail OPEN on its own internal error (return the reply unscanned) rather
# than raise -- this is the last of three enforcement layers, not the first,
# so finalize_turn itself never needs to special-case a hook failure.
_reply_scan_check: ContextVar[ReplyScanCheck | None] = ContextVar("reply_scan_check", default=None)


def set_reply_scan_check(check_fn: ReplyScanCheck | None) -> None:
    """Call once per turn (see domains/dkl/live_overlay.py's dkl_overlay())
    with a coroutine `(reply_text) -> reply_text` that finalize_turn runs
    the fully-composed reply through as the very last step before any
    response path returns it to the patient."""
    _reply_scan_check.set(check_fn)


@dataclass
class TurnContext:
    """Everything a turn needs, resolved once up front so both the
    streaming and non-streaming handlers build it identically."""

    session_id: str
    user_id: str
    behavioral_memory_enabled: bool
    store: BaseStore | None
    invoke_config: dict[str, Any]
    turn_input: dict[str, list[BaseMessage]] | Command[Any] | None
    messages_before_count: int
    """How many messages this thread had *before* this turn ran — since the
    checkpointer accumulates the full thread history, result["messages"]
    (ainvoke) and state_snapshot.values["messages"] (aget_state) both return
    every message ever exchanged on this thread, not just this turn's. Content
    blocks and behavioral-pattern extraction must only look at messages past
    this index, or a fact from turn 1 (e.g. a completed booking) gets
    re-extracted and re-recorded on every subsequent, unrelated turn."""
    customer_message: str | None = None
    """The customer's new message this turn (None for resumes); customer memory reads
    it for lasting facts once the turn is done."""


class NoResumePendingError(ValueError):
    """Raised when a request sets `resume` but the thread has no pending
    human-in-the-loop interrupt to resume. Without this check, LangGraph
    silently runs a *fresh* turn from the graph's normal entry point instead
    of erroring — the resume value is simply never consumed, since there's no
    interrupt() call waiting for it — which would otherwise look like a
    working resume when it's actually a silent no-op."""

    def __init__(self, session_id: str) -> None:
        super().__init__(f"no pending confirmation to resume for session {session_id!r}")


class PendingHumanReviewError(ValueError):
    """Raised when a new message would overwrite a paused HITL turn."""

    def __init__(
        self, session_id: str, action_requests: list[dict[str, Any]] | None = None
    ) -> None:
        super().__init__(
            f"session {session_id!r} is awaiting approval; approve or reject the pending action first"
        )
        # The transport layer needs this public, redacted-safe action metadata to
        # recreate an approval control after a worker restart. It never includes
        # hidden reasoning or tool output.
        self.action_requests = action_requests or []


@dataclass
class TurnResult:
    reply: str
    content_blocks: list[ContentBlock] = field(default_factory=list)
    had_interrupt: bool = False
    interrupt_action_requests: list[dict[str, Any]] = field(default_factory=list)


async def repair_missing_tool_call_results(
    agent: Any,
    *,
    invoke_config: dict[str, Any],
    tool_call_ids: set[str] | None = None,
    existing_state: Any | None = None,
) -> bool:
    """Close stale assistant calls identified by checkpoint state.

    This is safe to run after OpenAI rejects a transcript: the provider has
    rejected the request before a model or tool action can execute. A live
    HITL interrupt is deliberately left untouched because its matching tool
    result must be produced by LangGraph when the user resumes it.
    """
    state = existing_state if existing_state is not None else await agent.aget_state(invoke_config)
    if state.interrupts:
        return False
    unresolved = _unresolved_tool_calls((state.values or {}).get("messages", []))
    if tool_call_ids is not None:
        unresolved = [call for call in unresolved if str(call.get("id")) in tool_call_ids]
    if not unresolved:
        return False
    await agent.aupdate_state(
        invoke_config,
        {"messages": [_interrupted_tool_call_message(call) for call in unresolved]},
    )
    return True


async def _repair_orphaned_tool_calls(
    agent: Any,
    *,
    invoke_config: dict[str, Any],
    existing_state: Any,
) -> Any:
    """Close stale tool calls so a later model request has a valid transcript.

    We never fabricate a successful result. The model receives an explicit
    failed/cancelled result and must verify state before proposing a retry.
    """
    if existing_state.interrupts:
        return existing_state
    repaired = await repair_missing_tool_call_results(
        agent, invoke_config=invoke_config, existing_state=existing_state
    )
    return await agent.aget_state(invoke_config) if repaired else existing_state


async def build_turn_context(
    request: ChatRequest,
    *,
    runtime: AgentRuntime,
    agent: Any,
    session_id: str,
    user_message_id: str | None = None,
) -> TurnContext:
    # Fresh per-turn cache for connector tool-call results — see
    # dynamic_tools.py's _turn_tool_cache docstring for why this can't just
    # live on the tool object itself (agents are cached/reused across turns).
    reset_turn_tool_cache()
    user_id = request.user_id or session_id
    store = runtime.store
    # Lets dynamic_tools.py's _call() swap a short slot_ref/contact_ref
    # handle for the real token right at the wire-call boundary, so the
    # model never has to reproduce a ~180-char JWT itself — see
    # set_token_vault_context's docstring for why this needs to be set per
    # turn rather than captured once when the agent (and its tools) is built.
    set_token_vault_context(store, domain=request.domain, session_id=session_id)
    behavioral_memory_enabled = (
        store is not None and runtime.get_domain_config(request.domain).behavioral_memory
    )

    set_turn_trace_context(session_id=session_id, user_id=user_id, langfuse=False)
    invoke_config = langgraph_invoke_config(
        run_name="agent-harness-chat",
        metadata={"domain": request.domain, "session_id": session_id},
        tags=[f"domain:{request.domain}"],
        session_id=session_id,
        user_id=user_id,
    )
    invoke_config["configurable"] = {"thread_id": session_id}
    # The LangGraph default of 25 is too small for a normal multi-step MCP
    # workflow: routing into a specialist, a read, an approval checkpoint,
    # a mutation and verification each consume graph steps. Keep a finite
    # ceiling so a genuine loop still stops, but do not turn valid work into
    # a generic failure halfway through.
    #
    # A subagent delegation (deepagents' `task` tool) runs its own nested
    # graph against this SAME recursion budget, not a fresh one — its
    # before_model/after_model middleware chain (transcript integrity, model-
    # call limit, PII x2, per-tool-call-limit x N of that subagent's own
    # tools) costs real steps every bit as much as the root graph's does. A
    # single write-capable turn that identifies the caller, records
    # pre-screening answers, and creates the booking is three tool calls
    # through that same chain inside one subagent — comfortably 3-4x the
    # step cost of one root-level read, which is what 60 was originally
    # calibrated against.
    invoke_config["recursion_limit"] = 150

    # The checkpointer accumulates full thread history — record how many
    # messages exist *before* this turn so extraction can later look only at
    # what this specific turn added, not the whole thread's history.
    existing_state = await agent.aget_state(invoke_config)
    existing_state = await _repair_orphaned_tool_calls(
        agent, invoke_config=invoke_config, existing_state=existing_state
    )
    messages_before_count = len((existing_state.values or {}).get("messages", []))

    superseded_actions: list[dict[str, Any]] = []
    if request.message is not None and existing_state.interrupts:
        superseded_actions = _extract_interrupt_action_requests(
            {"__interrupt__": existing_state.interrupts}
        )
        if not request.supersede_pending_approval:
            raise PendingHumanReviewError(session_id, superseded_actions)
        # No explicit cancel: a new message starts a new run, so LangGraph drops the
        # paused one and deepagents' PatchToolCallsMiddleware closes its dangling
        # `task` call as cancelled. Names only in the log: args can carry patient data.
        log.info(
            "pending_approval_superseded",
            session_id=session_id,
            actions=[a.get("name") for a in superseded_actions],
        )

    turn_input: dict[str, list[BaseMessage]] | Command[Any] | None
    if request.resume is not None:
        if not existing_state.interrupts:
            raise NoResumePendingError(session_id)
        decisions = [d.model_dump(exclude_none=True) for d in request.resume]
        pending_actions = _extract_interrupt_action_requests(
            {"__interrupt__": existing_state.interrupts}
        )
        if len(decisions) != len(pending_actions):
            raise ValueError(
                "Every action awaiting review needs a decision. "
                f"This approval has {len(pending_actions)} pending action(s), "
                f"but received {len(decisions)} decision(s)."
            )
        turn_input = Command(resume={"decisions": decisions})
    elif request.resume_paused:
        # LangGraph's own resume-after-interruption idiom: input=None on an
        # existing thread continues the Pregel loop from its last completed
        # checkpoint instead of starting a fresh run (see
        # langgraph/pregel/_loop.py's Loop._first: "None input: resume after
        # interrupt (invoke(None, config))"). No HumanMessage is appended —
        # this isn't new user input, just continuing work that
        # POST /chat/{session_id}/pause cut off mid-generation.
        turn_input = None
    else:
        turn_messages: list[BaseMessage] = []
        if behavioral_memory_enabled and store is not None:
            observations = await list_observations(store, domain=request.domain, user_id=user_id)
            context = format_observations_for_prompt(observations)
            if context is not None:
                turn_messages.append(SystemMessage(content=context))
        if superseded_actions and (note := superseded_action_note(superseded_actions)):
            turn_messages.append(SystemMessage(content=note))
        if messages_before_count == 0:
            # First turn of a conversation: tell the agent who this is, if the
            # channel proves it and we know them from before (customer memory).
            from src.services.customer_memory import brief_for_session

            brief = await brief_for_session(session_id, request.domain or "")
            if brief:
                turn_messages.append(SystemMessage(content=brief))
        from src.domains.concierge import date_note

        if today := date_note(request.domain or ""):
            turn_messages.append(SystemMessage(content=today))
        if request.stale_context_gap_hours is not None:
            stale = stale_context_note(request.stale_context_gap_hours)
            turn_messages.append(SystemMessage(content=stale))
        # Stamping ChatMessage.id onto this HumanMessage's id is what lets
        # sessions.py's edit-and-regenerate route later find and remove this
        # exact checkpointed message via RemoveMessage — confirmed
        # empirically that langgraph's add_messages/checkpointer preserve an
        # explicitly-set id rather than overwriting it.
        customer_text = request.message or ""
        turn_messages.append(
            HumanMessage(content=customer_text, id=user_message_id)
            if user_message_id
            else HumanMessage(content=customer_text)
        )
        # The coordinator sometimes answers "noted" without saving shared contact
        # details; a turn-local reminder right after the message fixes most of that
        # (the background capture in customer_facts is the guaranteed backstop).
        from src.services.customer_facts import contact_nudge

        if nudge := contact_nudge(request.domain or "", customer_text):
            turn_messages.append(SystemMessage(content=nudge))
        turn_input = {"messages": turn_messages}

    return TurnContext(
        session_id=session_id,
        user_id=user_id,
        behavioral_memory_enabled=behavioral_memory_enabled,
        store=store,
        invoke_config=invoke_config,
        turn_input=turn_input,
        messages_before_count=messages_before_count,
        customer_message=request.message if request.resume is None and not request.resume_paused else None,
    )


def _extract_reply(messages: Sequence[BaseMessage]) -> str:
    return next(
        (display_text(m.content) for m in reversed(messages) if isinstance(m, AIMessage)),
        "",
    )


def _extract_interrupt_action_requests(result: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten each pending Interrupt's HITLRequest into plain dicts, joining
    each ActionRequest with its ReviewConfig (matched by action_name — a
    HITLRequest's action_requests/review_configs lists are built in the same
    order per interrupted tool call, but action_name is the stable key,
    not list position) so allowed_decisions travels alongside name/args."""
    interrupts = result.get("__interrupt__") or ()
    requests: list[dict[str, Any]] = []
    for entry in interrupts:
        value = getattr(entry, "value", entry)
        if not isinstance(value, dict):
            continue
        review_configs = {
            rc.get("action_name"): rc.get("allowed_decisions", [])
            for rc in value.get("review_configs", [])
        }
        for action_request in value.get("action_requests", []):
            requests.append(
                {
                    **action_request,
                    "allowed_decisions": review_configs.get(action_request.get("name"), []),
                }
            )
    return requests


async def finalize_turn(result: dict[str, Any], *, ctx: TurnContext, domain: str) -> TurnResult:
    """Common post-processing once a turn (fresh or resumed) has finished or
    paused: extract the reply/content-blocks, and — only for turns that ran
    to completion, not ones still paused on this same call — record
    behavioral-memory observations.

    result["messages"] is the FULL accumulated thread history (the
    checkpointer's job), not just this call's messages — extraction is
    scoped to messages[ctx.messages_before_count:] so a fact from an earlier
    turn (e.g. a completed booking) isn't re-extracted/re-recorded on every
    later, unrelated turn on the same session.

    The reply-scan backstop (see set_reply_scan_check above) runs here, on
    the freshly extracted reply, before content-block extraction or
    behavioral-memory recording -- both of those look at the messages
    themselves, not TurnResult.reply, so a reply this hook replaces (issue
    #72) never affects what they record."""
    all_messages: Sequence[BaseMessage] = result.get("messages", [])
    new_messages = list(all_messages)[ctx.messages_before_count :]

    reply = _extract_reply(new_messages)
    reply_scan_check = _reply_scan_check.get()
    if reply_scan_check is not None:
        reply = await reply_scan_check(reply)
    content_blocks = extract_content_blocks(new_messages)
    # Remember lasting facts the customer stated (background, proven channels only).
    # After the turn, so facts the agent saved itself this turn count as known.
    from src.services.customer_facts import schedule_fact_capture

    schedule_fact_capture(ctx.session_id, ctx.customer_message)
    from src.services.conversation_summary import schedule_sweep

    schedule_sweep()  # summarise other conversations that have gone quiet (background)
    interrupt_requests = _extract_interrupt_action_requests(result)
    had_interrupt = bool(interrupt_requests)

    if ctx.behavioral_memory_enabled and ctx.store is not None:
        try:
            for pattern in extract_patterns(new_messages, had_interrupt=had_interrupt):
                await add_observation(ctx.store, domain=domain, user_id=ctx.user_id, text=pattern)
        except Exception:
            # A vector-indexed store's embedding call is a third-party network
            # request (see memory/backends.py's _embedding_index_config) that
            # can reject a batch for reasons that have nothing to do with this
            # turn — same posture as service.py's _persist_reply: a reply the
            # model already produced correctly must not 500 because storing a
            # "nice to have" behavioral observation about it failed.
            log.exception(
                "behavioral_observation_write_failed", domain=domain, session_id=ctx.session_id
            )

    return TurnResult(
        reply=reply,
        content_blocks=content_blocks,
        had_interrupt=had_interrupt,
        interrupt_action_requests=interrupt_requests,
    )
