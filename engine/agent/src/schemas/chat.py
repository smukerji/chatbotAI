from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from src.schemas.content_blocks import ContentBlock


class ResumeDecision(BaseModel):
    type: Literal["approve", "edit", "reject", "respond"]
    args: dict[str, object] | None = None
    """Replacement tool-call args — only meaningful when type="edit"."""
    message: str | None = None
    """Human-readable reason — only meaningful when type in ("reject", "respond")."""


class ChatRequest(BaseModel):
    message: str | None = Field(default=None, min_length=1, max_length=4000)
    """Required unless `resume` is set — a turn either starts new work or
    resumes paused work, never both."""
    session_id: str | None = None
    domain: str = ""
    channel: str | None = None
    """Which channel/integration this message is coming from (e.g. "instagram",
    "crm") — read only on a DKL domain's first turn, to resolve a booking's
    channel-source field without ever asking the patient. Defaults to "crm"
    when unset, matching the fallback DKL's own prompt already documents (see
    domains/dkl/template.py's list_booking_channel_source_refs instruction). A
    webhook-driven channel (WhatsApp/Telegram) never sets this — it already
    gets a channel and, where the provider supplies one, a contact identity
    from channels/clinic_bridge.py's own marker instead."""
    conversation_identity: str | None = None
    """This conversation's contact-identity value on a DKL domain — a
    WhatsApp phone number or a DKL in-app patient id, whichever DKL's inbound
    webhook supplied for this message (see DklInboundMessage.patient_identity_key
    in schemas/dkl.py). Unlike `channel`, read on every turn, not just the
    first — DKL resends senderKey/patientId on every message, and the
    turn-0-only marker plus the live per-turn identity-resolution overlay
    (domains/dkl/live_overlay.py) each use it differently. Always paired with
    identity_kind; never set without it. Only
    src/api/routes/dkl_inbound.py sets this today."""
    identity_kind: Literal["phone", "customer_id"] | None = None
    """What conversation_identity's value actually is. "phone" for a real
    contact number (WhatsApp senderKey); "patient_id" for DKL's own internal
    clinic-membership id (in-app chat's patientId — DKL's own docs call this
    the "CRM patient id"). Determines both how the turn-0 marker tags the
    value and which DKL lookup tool identity resolution calls."""
    user_id: str | None = None
    """Stable identity behavioral memory is keyed by. Overwritten by the chat
    route with the authenticated caller's id (see CurrentUser in
    src/api/routes/chat.py) — any client-supplied value here is ignored, not
    trusted. Falls back to session_id if still unset after that (shouldn't
    happen once auth is always enforced, but build_turn_context handles it)."""
    stream: bool = False
    """When true, the response is text/event-stream (see src/schemas/sse_events.py)
    instead of a single ChatResponse JSON body."""
    debug: bool = False
    """When true and stream is false, ChatResponse.tool_calls is populated with
    this turn's full tool-call trace (including nested subagent/MCP calls),
    collected via the same astream_events consumption the SSE path uses — see
    execute_prepared_chat_turn. Internal/admin debug tooling only: args and
    tool output can carry PII or raw backend data, so this must never be set
    for a real end-user chat client. Ignored when stream is true."""
    resume: list[ResumeDecision] | None = None
    """Set instead of `message` to resume a turn paused by a human-in-the-loop
    gate (see InterruptEvent) — one decision per pending action_request, in
    the same order the interrupt reported them. Requires session_id: resuming
    is meaningless without an existing paused thread."""
    resume_paused: bool = False
    """Set instead of `message`/`resume` to continue a turn that was cut off
    mid-generation by POST /chat/{session_id}/pause (see PausedEvent).
    Unlike `resume`, which feeds a decision into a pending human-in-the-loop
    interrupt() call, this carries no new input at all — LangGraph's own
    fault-tolerance idiom for continuing a thread from its last checkpoint is
    invoking with input=None, which is exactly what this turns into in
    build_turn_context. Requires session_id."""

    supersede_pending_approval: bool = False
    """Only meaningful with `message`. When the thread is paused on a pending
    approval, a new message normally fails with PendingHumanReviewError until
    that approval is resumed. Set, the pending action is instead cancelled in
    place (never runs, history and session_id kept) and this message is handled
    in the same pass (issue #122). DKL's inbound relay has no resume path, so a
    patient who messages during an approval would otherwise get the fixed
    fallback reply for ever. Only src/api/routes/dkl_inbound.py sets this today;
    every other caller keeps the guard."""

    stale_context_gap_hours: float | None = None
    """Only meaningful with `message`. Set by a caller whose thread never
    expires when the patient writes after a long silence: hours since their
    previous message. build_turn_context then adds a one-time note telling the
    model that earlier slot offers may be out of date (issue #123). Stored
    messages carry no timestamps, so the model cannot work this out itself.
    Only src/api/routes/dkl_inbound.py sets this today."""

    @model_validator(mode="after")
    def _message_xor_resume(self) -> ChatRequest:
        if self.resume is not None:
            if self.message is not None:
                raise ValueError("provide either message or resume, not both")
            if self.resume_paused:
                raise ValueError("provide either resume or resume_paused, not both")
            if self.session_id is None:
                raise ValueError("resume requires session_id")
        elif self.resume_paused:
            if self.message is not None:
                raise ValueError("provide either message or resume_paused, not both")
            if self.session_id is None:
                raise ValueError("resume_paused requires session_id")
        elif self.message is None:
            raise ValueError("message is required when resume is not set")
        return self


class ChatResponse(BaseModel):
    reply: str
    session_id: str
    domain: str
    content_blocks: list[ContentBlock] = Field(default_factory=list)
    execution: dict[str, object] | None = None
    """Safe execution summary for Admin testing; never contains prompts or tool output."""
    tool_calls: list[dict[str, object]] | None = None
    timeline: list[dict[str, object]] | None = None
    pending_actions: list[dict[str, object]] | None = None
    """Set when this turn paused for approval: the held actions (name, args)."""
    """Step-by-step record of this reply: delegations to specialists and every
    tool they ran, in order, with status and timing (see agents/timeline.py)."""
    """Populated only when the request set ChatRequest.debug=True — this turn's
    tool_call/tool_result/thinking events (see src/schemas/sse_events.py),
    including nested subagent/MCP calls. None for every ordinary request;
    never sent to a real end-user chat client."""
