"""Customer memory, owner side: what the business sees and can change.

Everything is scoped to one business (Domain): an id from another business behaves
exactly like an id that doesn't exist.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import delete, func, or_, select

from src.models.chat_message import ChatMessage
from src.models.customer import (
    FACT,
    OPEN_ITEM,
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.services.conversation_summary import open_items
from src.services.customer_memory import add_note, timeline
from src.services.customers import CustomerError, delete_customer, get_customer, merge_customers

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

MAX_TAGS = 20
MAX_TAG_CHARS = 40


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value else None


def _identity_out(i: CustomerIdentity) -> dict[str, Any]:
    return {
        "id": i.id, "kind": i.kind, "value": i.value, "source": i.source,
        "verified": i.verified, "created_at": _iso(i.created_at),
    }


def _note_out(n: CustomerNote) -> dict[str, Any]:
    return {
        "id": n.id, "kind": n.kind, "text": n.text, "source": n.source,
        "verified": n.verified, "created_at": _iso(n.created_at),
    }


def _customer_out(c: Customer) -> dict[str, Any]:
    return {
        "id": c.id, "display_name": c.display_name, "tags": list(c.tags or []), "summary": c.summary,
        "first_seen_at": _iso(c.first_seen_at), "last_seen_at": _iso(c.last_seen_at),
    }


async def list_customers(
    session: AsyncSession, domain_id: str, *, q: str = "", limit: int = 50, offset: int = 0
) -> dict[str, Any]:
    """Newest-active first. ``q`` matches name, phone (digits) or email/channel text."""
    query = select(Customer).where(Customer.domain_id == domain_id, Customer.merged_into_id.is_(None))
    q = q.strip()
    if q:
        like = f"%{q.lower()}%"
        digits = "".join(ch for ch in q if ch.isdigit())
        ident_match = select(CustomerIdentity.customer_id).where(
            CustomerIdentity.domain_id == domain_id,
            or_(
                func.lower(CustomerIdentity.value).like(like),
                *([CustomerIdentity.value.like(f"%{digits}%")] if len(digits) >= 4 else []),
            ),
        )
        query = query.where(or_(func.lower(Customer.display_name).like(like), Customer.id.in_(ident_match)))
    total = (await session.execute(select(func.count()).select_from(query.subquery()))).scalar_one()
    rows = list(
        (
            await session.execute(
                query.order_by(Customer.last_seen_at.desc(), Customer.id).offset(offset).limit(limit)
            )
        ).scalars().all()
    )
    ids = [c.id for c in rows]
    idents: dict[str, list[CustomerIdentity]] = {i: [] for i in ids}
    channels: dict[str, set[str]] = {i: set() for i in ids}
    convos: dict[str, int] = dict.fromkeys(ids, 0)
    facts: dict[str, int] = dict.fromkeys(ids, 0)
    if ids:
        for i in (
            await session.execute(
                select(CustomerIdentity).where(CustomerIdentity.customer_id.in_(ids)).order_by(CustomerIdentity.created_at)
            )
        ).scalars():
            idents[i.customer_id].append(i)
        for link in (await session.execute(select(CustomerSession).where(CustomerSession.customer_id.in_(ids)))).scalars():
            convos[link.customer_id] += 1
            if link.channel:
                channels[link.customer_id].add(link.channel)
        for cid, n in (
            await session.execute(
                select(CustomerNote.customer_id, func.count())
                .where(CustomerNote.customer_id.in_(ids), CustomerNote.kind == FACT)
                .group_by(CustomerNote.customer_id)
            )
        ).all():
            facts[cid] = n
    items = []
    for c in rows:
        out = _customer_out(c)
        out["identities"] = [_identity_out(i) for i in idents[c.id]]
        out["channels"] = sorted(channels[c.id])
        out["conversations"] = convos[c.id]
        out["facts"] = facts[c.id]
        items.append(out)
    return {"total": total, "items": items}


async def customer_detail(session: AsyncSession, domain_id: str, customer_id: str) -> dict[str, Any] | None:
    customer = await get_customer(session, domain_id, customer_id)
    if customer is None:
        return None
    idents = (
        await session.execute(
            select(CustomerIdentity).where(CustomerIdentity.customer_id == customer.id).order_by(CustomerIdentity.created_at)
        )
    ).scalars().all()
    links = (
        await session.execute(
            select(CustomerSession).where(CustomerSession.customer_id == customer.id).order_by(CustomerSession.last_at.desc())
        )
    ).scalars().all()
    merges = (
        await session.execute(
            select(CustomerMergeLog)
            .where(CustomerMergeLog.kept_id == customer.id)
            .order_by(CustomerMergeLog.created_at.desc())
        )
    ).scalars().all()
    events = await timeline(session, domain_id, customer.id, limit=200)
    out = _customer_out(customer)
    out["identities"] = [_identity_out(i) for i in idents]
    out["conversations"] = [
        {"session_id": s.session_id, "channel": s.channel, "verified": s.trusted,
         "first_at": _iso(s.first_at), "last_at": _iso(s.last_at),
         "summary": s.summary, "summary_at": _iso(s.summary_at)}
        for s in links
    ]
    out["open_items"] = [
        {"id": n.id, "text": n.text, "session_id": n.session_id, "created_at": _iso(n.created_at)}
        for n in await open_items(session, customer.id)
    ]
    out["merges"] = [
        {"id": g.id, "reason": g.reason, "merged_id": g.merged_id, "created_at": _iso(g.created_at),
         "undone_at": _iso(g.undone_at), "can_undo": g.undone_at is None}
        for g in merges
    ]
    out["timeline"] = [
        {
            **{k: v for k, v in e.items() if k not in ("at", "resolved_at")},
            "at": _iso(e["at"]),
            **({"resolved_at": _iso(e["resolved_at"])} if "resolved_at" in e else {}),
        }
        for e in events
    ]
    return out


async def update_customer(
    session: AsyncSession,
    domain_id: str,
    customer_id: str,
    *,
    display_name: str | None = None,
    tags: list[str] | None = None,
    summary: str | None = None,
) -> Customer | None:
    customer = await get_customer(session, domain_id, customer_id)
    if customer is None:
        return None
    if display_name is not None:
        customer.display_name = display_name.strip()[:255]
    if tags is not None:
        clean = []
        for tag in tags:
            tag = " ".join(str(tag).split())[:MAX_TAG_CHARS]
            if tag and tag.lower() not in {t.lower() for t in clean}:
                clean.append(tag)
        customer.tags = clean[:MAX_TAGS]
    if summary is not None:
        customer.summary = summary.strip()[:2000]
    await session.flush()
    return customer


async def add_owner_note(session: AsyncSession, domain_id: str, customer_id: str, text: str) -> CustomerNote | None:
    customer = await get_customer(session, domain_id, customer_id)
    if customer is None:
        return None
    return await add_note(session, customer, kind=FACT, text=text, source="owner", verified=True)


async def _note(session: AsyncSession, domain_id: str, customer_id: str, note_id: str) -> CustomerNote | None:
    customer = await get_customer(session, domain_id, customer_id)
    note = await session.get(CustomerNote, note_id)
    if customer is None or note is None or note.customer_id != customer.id:
        return None
    return note


async def edit_note(session: AsyncSession, domain_id: str, customer_id: str, note_id: str, text: str) -> CustomerNote | None:
    note = await _note(session, domain_id, customer_id, note_id)
    if note is None:
        return None
    note.text = " ".join(text.split())[:300]
    note.source, note.verified = "owner", True  # the owner vouches for it now
    await session.flush()
    return note


async def resolve_open_item(
    session: AsyncSession, domain_id: str, customer_id: str, note_id: str
) -> CustomerNote | None:
    """The owner marks a follow-up as done; it then drops out of the agent's brief.

    Only open items can be resolved; resolving one twice keeps the first time.
    """
    note = await _note(session, domain_id, customer_id, note_id)
    if note is None or note.kind != OPEN_ITEM:
        return None
    if note.resolved_at is None:
        note.resolved_at = datetime.utcnow()
        await session.flush()
    return note


async def delete_note(session: AsyncSession, domain_id: str, customer_id: str, note_id: str) -> bool:
    note = await _note(session, domain_id, customer_id, note_id)
    if note is None:
        return False
    await session.delete(note)
    await session.flush()
    return True


async def remove_identity(session: AsyncSession, domain_id: str, customer_id: str, identity_id: str) -> bool:
    """Drop a wrong phone/email/channel from a customer (e.g. a typo, a shared number).

    Conversations that reached this customer only through it stay linked; undo a merge
    instead when two people were wrongly joined.
    """
    customer = await get_customer(session, domain_id, customer_id)
    ident = await session.get(CustomerIdentity, identity_id)
    if customer is None or ident is None or ident.customer_id != customer.id:
        return False
    await session.delete(ident)
    await session.flush()
    return True


async def owner_merge(session: AsyncSession, domain_id: str, keep_id: str, merge_id: str) -> CustomerMergeLog | None:
    keep = await get_customer(session, domain_id, keep_id)
    other = await get_customer(session, domain_id, merge_id)
    if keep is None or other is None:
        return None
    if keep.id == other.id:
        raise CustomerError("these are already the same customer")
    return await merge_customers(session, domain_id, keep=keep, merge=other, reason="merged by the business")


async def conversation_ids(session: AsyncSession, domain_id: str, customer_id: str) -> list[str]:
    """Every conversation of this customer, including records merged into it."""
    root = await get_customer(session, domain_id, customer_id)
    if root is None:
        return []
    ids, frontier = {root.id}, [root.id]
    while frontier:
        children = (
            await session.execute(select(Customer.id).where(Customer.merged_into_id.in_(frontier)))
        ).scalars().all()
        frontier = [c for c in children if c not in ids]
        ids.update(frontier)
    return list(
        (await session.execute(select(CustomerSession.session_id).where(CustomerSession.customer_id.in_(ids)))).scalars()
    )


async def forget_customer(
    session: AsyncSession, domain_id: str, customer_id: str, *, erase_conversations: bool
) -> tuple[bool, list[str]]:
    """Delete the customer; with ``erase_conversations`` also their chat transcripts.

    Returns (deleted, session ids whose transcripts were erased) so the caller can also
    drop the agent's own thread memory for them.
    """
    sessions = await conversation_ids(session, domain_id, customer_id) if erase_conversations else []
    if not await delete_customer(session, domain_id, customer_id):
        return False, []
    if sessions:
        await session.execute(delete(ChatMessage).where(ChatMessage.session_id.in_(sessions)))
        await session.flush()
    return True, sessions
