"""Customer memory, read side: timeline, the agent's per-conversation brief, and notes.

Privacy rule: the agent only sees a customer's earlier history in a *trusted*
conversation (the channel proves who is writing, e.g. a WhatsApp number). On the website
anyone can type someone else's email, so an untrusted chat never gets a brief and the
history tool refuses. Notes that came from an untrusted chat are labelled as such.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import select

from src.models.chat_message import ChatMessage
from src.models.customer import (
    BOOKING,
    EMAIL,
    FACT,
    OPEN_ITEM,
    PHONE,
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.services.customers import get_customer

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

log = structlog.get_logger(__name__)

MAX_NOTE_CHARS = 300
MAX_FACTS_PER_CUSTOMER = 50
MAX_BRIEF_CHARS = 2500
_BRIEF_FACTS = 6
_BRIEF_BOOKINGS = 3
_BRIEF_OPEN = 5
_BRIEF_SUMMARIES = 3
_BRIEF_LAST_MESSAGES = 4
_SNIPPET = 200
_RESUME_PREFIX = "[Resumed session with decision:"


def clean_message_text(text: str) -> str:
    """Strip the engine's internal context lines (channel marker, handover note,
    business-sent context) so only what the customer wrote remains."""
    for marker in ("[Customer's new message]\n", "[Customer's reply]\n"):
        if marker in text:
            text = text.rsplit(marker, 1)[1]
    if text.startswith("[channel: "):
        text = text.split("\n", 1)[1] if "\n" in text else ""
    return text.strip()


def _fact_key(text: str) -> str:
    """Same fact regardless of case, punctuation and spacing."""
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def _day(value: datetime | None) -> str:
    return f"{value.day} {value:%b %Y}" if value else "?"


def _cut(text: str, limit: int = _SNIPPET) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


@dataclass(frozen=True)
class SessionCustomer:
    customer: Customer
    link: CustomerSession


async def customer_for_session(session: AsyncSession, session_id: str) -> SessionCustomer | None:
    """The live customer this conversation is linked to, if any."""
    if not session_id:
        return None
    link = (
        await session.execute(select(CustomerSession).where(CustomerSession.session_id == session_id))
    ).scalar_one_or_none()
    if link is None:
        return None
    customer = await get_customer(session, link.domain_id, link.customer_id)
    return SessionCustomer(customer, link) if customer is not None else None


async def add_note(
    session: AsyncSession,
    customer: Customer,
    *,
    kind: str,
    text: str,
    source: str = "agent",
    verified: bool = False,
    session_id: str | None = None,
    now: datetime | None = None,
) -> CustomerNote | None:
    text = _cut(text, MAX_NOTE_CHARS)
    if not text:
        return None
    now = now or datetime.utcnow()
    if kind == FACT:
        key = _fact_key(text)
        same = next(
            (
                n
                for n in (
                    await session.execute(
                        select(CustomerNote).where(
                            CustomerNote.customer_id == customer.id, CustomerNote.kind == FACT
                        )
                    )
                ).scalars()
                if _fact_key(n.text) == key
            ),
            None,
        )
        if same is not None:  # saying the same thing twice just refreshes it
            same.created_at = now
            same.verified = same.verified or verified
            await session.flush()
            return same
    note = CustomerNote(
        domain_id=customer.domain_id, customer_id=customer.id, kind=kind, text=text,
        source=source, verified=verified, session_id=session_id, created_at=now,
    )
    session.add(note)
    await session.flush()
    if kind == FACT:  # keep the list short: drop the oldest facts past the cap
        facts = (
            await session.execute(
                select(CustomerNote)
                .where(CustomerNote.customer_id == customer.id, CustomerNote.kind == FACT)
                .order_by(CustomerNote.created_at.desc(), CustomerNote.id)
            )
        ).scalars().all()
        for old in facts[MAX_FACTS_PER_CUSTOMER:]:
            await session.delete(old)
        await session.flush()
    return note


async def _sessions(session: AsyncSession, customer_id: str) -> list[CustomerSession]:
    return list(
        (
            await session.execute(
                select(CustomerSession)
                .where(CustomerSession.customer_id == customer_id)
                .order_by(CustomerSession.last_at.desc())
            )
        ).scalars().all()
    )


async def _notes(session: AsyncSession, customer_id: str, limit: int | None = None) -> list[CustomerNote]:
    query = (
        select(CustomerNote)
        .where(CustomerNote.customer_id == customer_id)
        .order_by(CustomerNote.created_at.desc(), CustomerNote.id)
    )
    if limit:
        query = query.limit(limit)
    return list((await session.execute(query)).scalars().all())


async def _messages(session: AsyncSession, session_ids: list[str], limit: int) -> list[ChatMessage]:
    if not session_ids:
        return []
    rows = (
        await session.execute(
            select(ChatMessage)
            .where(ChatMessage.session_id.in_(session_ids))
            .order_by(ChatMessage.created_at.desc())
            .limit(limit)
        )
    ).scalars().all()
    return [m for m in rows if (m.text or "").strip() and not m.text.startswith(_RESUME_PREFIX)]


async def timeline(
    session: AsyncSession,
    domain_id: str,
    customer_id: str,
    *,
    limit: int = 100,
    trusted_only: bool = False,
) -> list[dict[str, Any]]:
    """Everything we know happened with this customer, newest first.

    Entries: {"at", "type": "message"|"note"|"merge", ...}. ``trusted_only`` keeps
    messages from trusted conversations only (what the agent may see).
    """
    customer = await get_customer(session, domain_id, customer_id)
    if customer is None:
        return []
    links = await _sessions(session, customer.id)
    channel_of = {link.session_id: link.channel for link in links}
    shown = [link.session_id for link in links if link.trusted or not trusted_only]
    out: list[dict[str, Any]] = []
    for m in await _messages(session, shown, limit):
        text = clean_message_text(m.text) if m.role == "user" else m.text.strip()
        if text:
            out.append(
                {
                    "at": m.created_at, "type": "message", "role": "customer" if m.role == "user" else "agent",
                    "text": text, "channel": channel_of.get(m.session_id, ""), "session_id": m.session_id,
                }
            )
    for n in await _notes(session, customer.id, limit):
        out.append(
            {
                "at": n.created_at, "type": "note", "kind": n.kind, "text": n.text,
                "source": n.source, "verified": n.verified, "id": n.id,
                **({"resolved_at": n.resolved_at} if n.kind == OPEN_ITEM else {}),
            }
        )
    if not trusted_only:
        merges = (
            await session.execute(
                select(CustomerMergeLog).where(
                    CustomerMergeLog.kept_id == customer.id, CustomerMergeLog.undone_at.is_(None)
                )
            )
        ).scalars().all()
        for g in merges:
            out.append({"at": g.created_at, "type": "merge", "text": g.reason, "id": g.id})
    out.sort(key=lambda e: e["at"] or datetime.min, reverse=True)
    return out[:limit]


_VISITOR_SUMMARIES = 3


async def _visitor_brief(
    session: AsyncSession, session_id: str, visitor: str, domain_name: str
) -> str | None:
    """Continuity for an unverified website chat: what earlier chats *from this same
    browser* were about (their summaries and what was left open). The browser proves
    nothing about the person, so no facts, contact details or bookings are included."""
    from src.models.domain import Domain

    if not domain_name:
        return None
    domain_id = (
        await session.execute(select(Domain.id).where(Domain.name == domain_name))
    ).scalar_one_or_none()
    if domain_id is None:
        return None
    earlier = (
        await session.execute(
            select(CustomerSession)
            .where(
                CustomerSession.domain_id == domain_id,
                CustomerSession.visitor == visitor,
                CustomerSession.session_id != session_id,
            )
            .order_by(CustomerSession.last_at.desc())
            .limit(20)
        )
    ).scalars().all()
    summarized = [s for s in earlier if s.summary.strip()][:_VISITOR_SUMMARIES]
    sessions = [s.session_id for s in earlier]
    still_open = (
        (
            await session.execute(
                select(CustomerNote)
                .where(
                    CustomerNote.session_id.in_(sessions),
                    CustomerNote.kind == OPEN_ITEM,
                    CustomerNote.resolved_at.is_(None),
                )
                .order_by(CustomerNote.created_at.desc())
                .limit(_BRIEF_OPEN)
            )
        ).scalars().all()
        if sessions
        else []
    )
    if not summarized and not still_open:
        return None
    lines = [
        "[Earlier website chats from this same browser. The person hasn't proven who they "
        "are, so use this only to pick up where things were left. Don't read out names, "
        "contact details or bookings from it, and don't claim to know them. If they want you "
        "to look up their details or past bookings, offer to email them a code "
        "(send_email_code) to confirm their email first.]"
    ]
    if still_open:
        lines.append("Still open from earlier (follow up if relevant):")
        lines += [f"- {_day(n.created_at)}: {_cut(n.text)}" for n in still_open]
    if summarized:
        lines.append("Earlier chats (newest first):")
        lines += [f"- {_day(s.last_at)}: {_cut(s.summary, 400)}" for s in summarized]
    return _cut("\n".join(lines), MAX_BRIEF_CHARS)


async def build_brief(
    session: AsyncSession, session_id: str, visitor: str = "", domain_name: str = ""
) -> str | None:
    """What the agent should know about the person in this conversation, or None.

    The full brief is only for trusted conversations, and only when there is something
    beyond this chat (an earlier conversation or a note) worth knowing. An unverified
    website chat with a ``visitor`` id gets the short same-browser brief instead.
    """
    found = await customer_for_session(session, session_id)
    if found is None or not found.link.trusted:
        if visitor and domain_name:
            return await _visitor_brief(session, session_id, visitor, domain_name)
        return None
    customer = found.customer
    links = await _sessions(session, customer.id)
    earlier = [link for link in links if link.session_id != session_id]
    notes = await _notes(session, customer.id, 60)
    if not earlier and not notes:
        return None
    facts = [n for n in notes if n.kind == FACT][:_BRIEF_FACTS]
    bookings = [n for n in notes if n.kind == BOOKING][:_BRIEF_BOOKINGS]
    still_open = [n for n in notes if n.kind == OPEN_ITEM and n.resolved_at is None][:_BRIEF_OPEN]

    idents = (
        await session.execute(
            select(CustomerIdentity).where(
                CustomerIdentity.customer_id == customer.id, CustomerIdentity.kind.in_((PHONE, EMAIL))
            )
        )
    ).scalars().all()
    channels = sorted({link.channel for link in earlier if link.channel})
    lines = [
        "[Customer memory: what we already know about the person in this chat. Use it to "
        "personalise and to skip questions already answered. Don't recite it unprompted, and "
        "never share it with anyone else.]",
        f"Name: {customer.display_name or 'unknown'}. Customer since {_day(customer.first_seen_at)}"
        + (
            f"; {len(earlier)} earlier conversation{'s' if len(earlier) != 1 else ''}"
            + (f" ({', '.join(channels)})" if channels else "")
            if earlier
            else ""
        )
        + ".",
    ]
    if idents:
        lines.append("On file: " + ", ".join(f"{i.kind} {i.value}" for i in idents[:4]) + ".")
    if customer.summary.strip():
        lines.append("Summary: " + _cut(customer.summary, 400))

    unverified = " (from a chat that didn't prove who was writing)"
    # Most useful first; a section that would overflow the budget is shortened or dropped.
    sections: list[list[str]] = []
    if still_open:
        sections.append(
            ["Still open from earlier (follow up if relevant):"]
            + [f"- {_day(n.created_at)}: {n.text}" for n in still_open]
        )
    summarized = [link for link in earlier if link.summary.strip()][:_BRIEF_SUMMARIES]
    if summarized:
        sections.append(
            ["Earlier conversations (newest first):"]
            + [f"- {_day(s.last_at)} ({s.channel or 'chat'}): {_cut(s.summary, 400)}" for s in summarized]
        )
    if facts:
        sections.append(
            ["Facts:"] + [f"- {n.text}{'' if n.verified else unverified}" for n in facts]
        )
    if bookings:
        sections.append(
            ["Bookings:"]
            + [f"- {_day(n.created_at)}: {n.text}{'' if n.verified else unverified}" for n in bookings]
        )
    last = next((link for link in earlier if link.trusted), None)
    if last is not None and not last.summary.strip():  # not summarised yet: show its last lines
        recent = list(reversed(await _messages(session, [last.session_id], _BRIEF_LAST_MESSAGES)))
        raw = []
        for m in recent:
            who = "Customer" if m.role == "user" else "Agent"
            text = clean_message_text(m.text) if m.role == "user" else m.text
            if text.strip():
                raw.append(f"  {who}: {_cut(text)}")
        if raw:
            sections.append([f"Last conversation ({_day(last.last_at)}, {last.channel or 'chat'}):", *raw])

    used = sum(len(x) + 1 for x in lines)
    for section in sections:
        kept = []
        for line in section:
            if used + len(line) + 1 > MAX_BRIEF_CHARS:
                break
            kept.append(line)
            used += len(line) + 1
        if len(kept) > 1:  # a heading with no lines under it says nothing
            lines.extend(kept)
        else:
            used -= sum(len(x) + 1 for x in kept)
    return "\n".join(lines)


async def brief_for_session(session_id: str, domain_name: str = "") -> str | None:
    """build_brief in its own DB session; never raises (memory must not break a turn)."""
    from src.connectors.torri_app import current_visitor_id
    from src.core.db import get_sessionmaker

    try:
        async with get_sessionmaker()() as session:
            return await build_brief(session, session_id, current_visitor_id(), domain_name)
    except Exception as exc:
        log.warning("customer_brief_failed", error=str(exc)[:200])
        return None


def format_history_for_agent(entries: list[dict[str, Any]], limit: int = 30) -> str:
    if not entries:
        return "No earlier history for this customer."
    out = []
    for e in entries[:limit]:
        if e["type"] == "message":
            who = "Customer" if e["role"] == "customer" else "Agent"
            out.append(f"{_day(e['at'])} [{e['channel'] or 'chat'}] {who}: {_cut(e['text'])}")
        elif e["type"] == "note":
            flag = "" if e["verified"] else " (unverified chat)"
            out.append(f"{_day(e['at'])} {e['kind']}{flag}: {e['text']}")
    return "\n".join(out)
