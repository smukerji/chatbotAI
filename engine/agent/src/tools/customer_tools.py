"""Customer memory tools for the agent (always on, own database only, no egress).

- get_customer_history: earlier conversations, bookings, leads and saved facts for the
  person in this chat. Refused unless the channel proves who is writing.
- remember_customer_fact: save one short, lasting fact about the person in this chat.

Both work on "the customer in this conversation" (resolved from the turn's session),
so the model can never ask about some other customer.
"""

from __future__ import annotations

import asyncio

import structlog
from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from src.services.customer_memory import (
    MAX_NOTE_CHARS,
    customer_for_session,
    format_history_for_agent,
    timeline,
)
from src.services.fact_review import DUPLICATE, NEW, REJECT, REPLACE, save_fact

log = structlog.get_logger(__name__)

_WAIT_FOR_CUSTOMER_S = 12.0
_WAIT_STEP_S = 0.5

NOT_VERIFIED = (
    "Not available: this chat hasn't proven who the customer is (e.g. a website chat). "
    "Don't share or guess past history here. On the website you can offer to email the "
    "customer a code (send_email_code) and, once verify_email_code succeeds, try again."
)
NO_CUSTOMER = (
    "NOT SAVED: no customer record for this chat yet. It is created once the customer "
    "shares a phone number or email (save the lead first, then try again). Don't tell the "
    "customer it was saved."
)


_FACT_REPLIES = {
    NEW: "Saved.",
    REPLACE: "Saved (replaced the older version of this fact).",
    DUPLICATE: "Already saved; nothing new to add.",
    REJECT: (
        "NOT SAVED: that isn't a lasting fact the customer stated about themselves (it is "
        "about this conversation, a one-off request, a guess or sensitive). Don't tell the "
        "customer it was saved."
    ),
}


def _current_session_id() -> str:
    from src.core.observability import _trace_session_id

    return _trace_session_id.get() or ""


class _NoArgs(BaseModel):
    pass


async def _get_customer_history() -> str:
    from src.core.db import get_sessionmaker

    try:
        async with get_sessionmaker()() as session:
            found = await customer_for_session(session, _current_session_id())
            if found is None:
                return NO_CUSTOMER
            if not found.link.trusted:
                return NOT_VERIFIED
            entries = await timeline(
                session, found.customer.domain_id, found.customer.id, limit=60, trusted_only=True
            )
            name = found.customer.display_name or "unknown name"
            return f"Customer: {name}\n" + format_history_for_agent(entries)
    except Exception as exc:
        log.warning("customer_history_failed", error=str(exc)[:200])
        return "Customer history is temporarily unavailable."


get_customer_history = StructuredTool.from_function(
    coroutine=_get_customer_history,
    name="get_customer_history",
    description=(
        "Look up what happened with the customer in this chat before: earlier conversations, "
        "bookings, leads and saved facts. Use it when the customer refers to something from "
        "before ('like last time', 'my booking', 'what did you tell me'). Takes no arguments."
    ),
    args_schema=_NoArgs,
)


class RememberFactInput(BaseModel):
    fact: str = Field(
        min_length=3,
        max_length=MAX_NOTE_CHARS,
        description=(
            "One short, lasting fact about this customer, in your own words, e.g. "
            "'Prefers evening appointments' or 'Allergic to nuts'. No passwords, card or "
            "ID numbers, or health details beyond what the business needs."
        ),
    )


async def _remember_customer_fact(fact: str) -> str:
    from src.core.db import get_sessionmaker

    session_id = _current_session_id()
    try:
        # The model often calls save_lead and this tool in the same step. The customer
        # record is linked only once save_lead's round trip to the Torri app finishes, so
        # wait briefly for it instead of dropping the fact.
        found = None
        waited = 0.0
        while True:
            async with get_sessionmaker()() as probe:
                found = await customer_for_session(probe, session_id)
            if found is not None or waited >= _WAIT_FOR_CUSTOMER_S:
                break
            await asyncio.sleep(_WAIT_STEP_S)
            waited += _WAIT_STEP_S
        if found is None:
            return NO_CUSTOMER
        async with get_sessionmaker()() as session:
            found = await customer_for_session(session, session_id)
            if found is None:
                return NO_CUSTOMER
            action, _ = await save_fact(
                session, found.customer, fact, source="agent",
                verified=found.link.trusted, session_id=found.link.session_id,
            )
            await session.commit()
            return _FACT_REPLIES[action]
    except Exception as exc:
        log.warning("customer_fact_failed", error=str(exc)[:200])
        return "Couldn't save that right now."


remember_customer_fact = StructuredTool.from_function(
    coroutine=_remember_customer_fact,
    name="remember_customer_fact",
    description=(
        "Save one lasting fact about the customer in this chat so you (and the business) "
        "remember it next time: preferences, constraints, important context. Not for "
        "one-off details of this conversation, and never for passwords, card or ID numbers."
    ),
    args_schema=RememberFactInput,
)
