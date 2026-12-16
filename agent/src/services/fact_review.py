"""Gatekeeper for customer facts written by the agent or the automatic extractor.

Live data showed four ways the fact list went wrong:
- near-duplicates ("Interested in renting." / "Customer is interested in renting.");
- stale facts kept next to their correction ("Prefers mornings" + "Prefers evenings now");
- statements about the conversation instead of the customer ("X is a returning customer.");
- one-off requests stored as lasting preferences ("Prefers viewings on Saturdays at 11am"
  from a single booking request).

So every new fact is checked before it is stored: cheap rules first, then one small model
call that compares it with what is already saved and answers new / duplicate / replace /
reject. Facts the owner types in the dashboard skip this (the owner is the authority).
If the model is unavailable the rules alone decide, and the fact is never lost.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING

import structlog
from rapidfuzz import fuzz
from sqlalchemy import select

from src.models.customer import FACT, CustomerNote
from src.services.customer_memory import MAX_NOTE_CHARS, add_note

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.models.customer import Customer

log = structlog.get_logger(__name__)

NEW, DUPLICATE, REPLACE, REJECT = "new", "duplicate", "replace", "reject"
_SIMILAR = 90  # rapidfuzz token_set_ratio at/above which two facts are the same fact
_MAX_COMPARE = 30

# Statements about the customer's status with the business or about this conversation,
# never something the customer told us about themselves.
_META = re.compile(
    r"\b(returning|repeat|existing|new|first[- ]time|regular|loyal)\s+(customer|client|visitor|user)\b"
    r"|\b(is|was)\s+a\s+(lead|prospect)\b"
    r"|\bsaved\s+as\s+a\s+lead\b"
    r"|\b(contacted|messaged|chatted\s+with|spoke\s+to|asked)\s+(us|the\s+(assistant|business|bot|agent))\b"
    r"|\b(has|had)\s+(a\s+)?(booking|appointment)\s+(on|for|at)\b"
    r"|\b(booked|requested|cancelled|canceled|scheduled)\s+(a|an|the)\s+"
    r"(viewing|appointment|booking|consultation|session|visit|table|order|call|tour)\b",
    re.I,
)
_SUBJECT = re.compile(r"^(the\s+)?(customer|client|user)\s+(is\s+|has\s+|was\s+)?", re.I)

PROMPT = """You maintain the list of lasting facts a business keeps about one customer.

Saved facts (numbered):
{existing}

Proposed new fact:
"{fact}"

Decide ONE action:
- "reject": not a lasting fact the customer stated about themselves. Reject statements about \
their status or this conversation ("is a returning customer", "asked about prices", "booked a \
viewing"), one-off requests for a specific date/time/item ("wants a viewing on Saturday at \
11am" is a single request, not a preference), guesses, and anything sensitive (passwords, door \
or access codes, card/bank/ID numbers).
- "duplicate": says the same thing as saved fact N, even if worded differently.
- "replace": updates or contradicts saved fact N (e.g. a new preferred time); the new fact wins.
- "new": a genuinely new lasting fact.

Reply with JSON only: {{"action": "new|duplicate|replace|reject", "n": <number or null>}}"""


@dataclass(frozen=True)
class Review:
    action: str
    target: CustomerNote | None = None
    reason: str = ""


def canonical(text: str, name: str = "") -> str:
    """The fact without a leading "The customer is"/"<their name>" subject."""
    out = " ".join((text or "").split())
    if name and out.lower().startswith(name.lower()):
        out = out[len(name):].lstrip(" ,:-'s")
        out = re.sub(r"^(is|has|was)\s+", "", out, flags=re.I)
    out = _SUBJECT.sub("", out)
    return (out[:1].upper() + out[1:]) if out else out


def _key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def rule_review(fact: str, existing: list[CustomerNote], name: str = "") -> Review | None:
    """Decide without a model when the answer is obvious; None means "ask the model"."""
    if _META.search(fact):
        return Review(REJECT, reason="about the conversation, not the customer")
    key = _key(canonical(fact, name))
    if not key:
        return Review(REJECT, reason="empty")
    for note in existing:
        if fuzz.token_set_ratio(key, _key(canonical(note.text, name))) >= _SIMILAR:
            return Review(DUPLICATE, note, "same as a saved fact")
    return None


def _parse(raw: str) -> tuple[str, int | None]:
    match = re.search(r"\{.*\}", raw or "", re.S)
    try:
        data = json.loads(match.group(0)) if match else {}
    except ValueError:
        data = {}
    action = str(data.get("action") or "").lower()
    n = data.get("n")
    return action, (n if isinstance(n, int) else None)


async def model_review(fact: str, existing: list[CustomerNote]) -> Review | None:
    from src.services.customer_facts import _model_spec

    spec = _model_spec()
    if spec is None:
        return None
    from src.core.llm import get_chat_model

    listed = "\n".join(f"{i}. {n.text}" for i, n in enumerate(existing, 1)) or "(none)"
    model = get_chat_model(spec[0], spec[1], temperature=0)
    reply = await model.ainvoke(PROMPT.format(existing=listed, fact=fact.replace('"', "'")))
    content = reply.content if isinstance(reply.content, str) else json.dumps(reply.content)
    action, n = _parse(content)
    target = existing[n - 1] if n is not None and 1 <= n <= len(existing) else None
    if action == REJECT:
        return Review(REJECT, reason="model: not a lasting fact")
    if action in (DUPLICATE, REPLACE) and target is not None:
        return Review(action, target, f"model: {action}")
    if action == NEW:
        return Review(NEW)
    return None


async def review_fact(session: AsyncSession, customer: Customer, fact: str) -> Review:
    existing = list(
        (
            await session.execute(
                select(CustomerNote)
                .where(CustomerNote.customer_id == customer.id, CustomerNote.kind == FACT)
                .order_by(CustomerNote.created_at.desc())
                .limit(_MAX_COMPARE)
            )
        ).scalars()
    )
    decided = rule_review(fact, existing, customer.display_name or "")
    if decided is not None:
        return decided
    try:
        decided = await model_review(fact, existing)
    except Exception as exc:  # the check must never lose a fact
        log.warning("fact_review_model_failed", error=str(exc)[:200])
    return decided or Review(NEW)


async def save_fact(
    session: AsyncSession,
    customer: Customer,
    fact: str,
    *,
    source: str,
    verified: bool,
    session_id: str | None,
) -> tuple[str, CustomerNote | None]:
    """Review then store one fact. Returns (action, the stored/refreshed note or None)."""
    text = canonical(fact, customer.display_name or "")[:MAX_NOTE_CHARS]
    review = await review_fact(session, customer, text)
    log.info("customer_fact_reviewed", action=review.action, reason=review.reason)
    if review.action == REJECT:
        return REJECT, None
    if review.action == DUPLICATE and review.target is not None:
        review.target.created_at = datetime.utcnow()
        review.target.verified = review.target.verified or verified
        await session.flush()
        return DUPLICATE, review.target
    if review.action == REPLACE and review.target is not None:
        await session.delete(review.target)
        await session.flush()
    note = await add_note(
        session, customer, kind=FACT, text=text, source=source,
        verified=verified, session_id=session_id,
    )
    return (REPLACE if review.action == REPLACE else NEW), note
