"""Customer memory: find-or-create the customer behind a message, lead or booking.

Matching rules (per business / Domain):
- Same phone number (digits with country code) -> same customer.
- Same email (case-insensitive) -> same customer.
- A channel id ('web:<thread>', 'telegram:<chat>', ...) only ever identifies one person,
  so an anonymous web visitor stays a separate customer until they give a phone or email.
- If one call carries identities that already belong to two or more different customers,
  they are the same person: the oldest record is kept, the others are merged into it, and
  every merge is logged so it can be undone.

Callers pass whatever they know; nothing here talks to a channel or the LLM.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from datetime import datetime
from typing import TYPE_CHECKING

from sqlalchemy import delete, select

from src.models.customer import (
    CHANNEL,
    EMAIL,
    IDENTITY_KINDS,
    PHONE,
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)

if TYPE_CHECKING:
    from collections.abc import Iterable

    from sqlalchemy.ext.asyncio import AsyncSession

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_MAX_MERGE_HOPS = 10


class CustomerError(ValueError):
    pass


@dataclass(frozen=True)
class Identity:
    kind: str
    value: str
    source: str = ""
    verified: bool = False


def normalize_phone(raw: str, default_country_code: str = "") -> str | None:
    """Digits only, with country code. Returns None when it can't be a phone number.

    '+91 98200 00000' -> '919820000000'; '0091…' -> '91…'. A local 10-digit number gets
    ``default_country_code`` (e.g. '91') when one is given, otherwise it is kept as typed.
    """
    digits = re.sub(r"\D", "", raw or "")
    if digits.startswith("00"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]  # national trunk prefix: 098200 00000 -> 9820000000
    if default_country_code and len(digits) == 10 and not digits.startswith(default_country_code):
        digits = default_country_code + digits
    return digits if 8 <= len(digits) <= 15 else None


def normalize_email(raw: str) -> str | None:
    email = (raw or "").strip().lower()
    return email if _EMAIL_RE.match(email) and len(email) <= 320 else None


def channel_key(provider: str, provider_user_id: str) -> str | None:
    provider, uid = (provider or "").strip().lower(), (provider_user_id or "").strip()
    return f"{provider}:{uid}"[:320] if provider and uid else None


def normalize(identity: Identity, default_country_code: str = "") -> Identity | None:
    if identity.kind not in IDENTITY_KINDS:
        raise CustomerError(f"unknown identity kind: {identity.kind}")
    if identity.kind == PHONE:
        value = normalize_phone(identity.value, default_country_code)
    elif identity.kind == EMAIL:
        value = normalize_email(identity.value)
    else:
        value = (identity.value or "").strip()[:320] or None
    if not value:
        return None
    return Identity(identity.kind, value, identity.source, identity.verified)


async def _live(session: AsyncSession, customer: Customer) -> Customer:
    """Follow merged_into links to the record that is still in use."""
    for _ in range(_MAX_MERGE_HOPS):
        if not customer.merged_into_id:
            return customer
        nxt = await session.get(Customer, customer.merged_into_id)
        if nxt is None:
            return customer
        customer = nxt
    return customer


async def _match_known_phones(
    session: AsyncSession, domain_id: str, clean: dict[tuple[str, str], Identity]
) -> dict[tuple[str, str], Identity]:
    """The same number arrives with and without a country code ('+91 98200 00000',
    '98200 00000'). Map a phone to a number this bot already stores when the last 10
    digits agree, so one person never becomes two customers."""
    out: dict[tuple[str, str], Identity] = {}
    for (kind, value), ident in clean.items():
        if kind == PHONE and len(value) >= 10:
            tail = value[-10:]
            known = (
                await session.execute(
                    select(CustomerIdentity.value).where(
                        CustomerIdentity.domain_id == domain_id,
                        CustomerIdentity.kind == PHONE,
                        CustomerIdentity.value.like(f"%{tail}"),
                    )
                )
            ).scalars().all()
            if known and value not in known:
                value = max(known, key=len)  # prefer the stored form that has a country code
                ident = replace(ident, value=value)
        key = (kind, value)
        prev = out.get(key)
        if prev is None or (ident.verified and not prev.verified):
            out[key] = ident
    return out


async def resolve_customer(
    session: AsyncSession,
    domain_id: str,
    identities: Iterable[Identity],
    *,
    display_name: str = "",
    default_country_code: str = "",
    create: bool = True,
    session_id: str | None = None,
    channel: str = "",
    trusted: bool = False,
    visitor: str = "",
    now: datetime | None = None,
) -> Customer | None:
    """Return the one live customer these identities belong to, creating or merging as needed.

    Returns None when no usable identity was given (nothing to remember them by), or
    when ``create`` is False and nobody matches (lookup only: an anonymous web visitor
    is not worth a record until they share a phone or email).

    ``session_id`` links the current conversation to the customer (``trusted`` when the
    channel proves who is writing); a conversation already linked to someone else means
    both records are the same person.
    The caller owns the transaction (flushes here, commit is theirs).
    """
    now = now or datetime.utcnow()
    clean: dict[tuple[str, str], Identity] = {}
    for raw in identities:
        ident = normalize(raw, default_country_code)
        if ident:
            prev = clean.get((ident.kind, ident.value))
            if prev is None or (ident.verified and not prev.verified):
                clean[(ident.kind, ident.value)] = ident
    if not clean and not session_id:
        return None
    clean = await _match_known_phones(session, domain_id, clean)

    link = None
    if session_id:
        link = (
            await session.execute(select(CustomerSession).where(CustomerSession.session_id == session_id))
        ).scalar_one_or_none()
        if link is not None and link.domain_id != domain_id:
            link = None

    rows = (
        await session.execute(
            select(CustomerIdentity).where(
                CustomerIdentity.domain_id == domain_id,
                CustomerIdentity.kind.in_({k for k, _ in clean}),
                CustomerIdentity.value.in_({v for _, v in clean}),
            )
        )
    ).scalars().all()
    existing = {(r.kind, r.value): r for r in rows if (r.kind, r.value) in clean}

    owners: dict[str, Customer] = {}
    for row in existing.values():
        cust = await session.get(Customer, row.customer_id)
        if cust is not None:
            cust = await _live(session, cust)
            owners[cust.id] = cust
    if link is not None:
        cust = await session.get(Customer, link.customer_id)
        if cust is not None:
            cust = await _live(session, cust)
            owners[cust.id] = cust

    if not owners:
        if not clean:
            return None
        if not create:
            return None
        customer = Customer(
            domain_id=domain_id, display_name=display_name.strip()[:255], first_seen_at=now, last_seen_at=now
        )
        session.add(customer)
        await session.flush()
    else:
        ordered = sorted(owners.values(), key=lambda c: (c.first_seen_at or now, c.created_at or now, c.id))
        customer = ordered[0]
        for other in ordered[1:]:
            shared = [f"{k} {v}" for (k, v), r in existing.items() if r.customer_id == other.id]
            await merge_customers(
                session, domain_id, keep=customer, merge=other,
                reason=("same " + ", ".join(shared))[:255] if shared else "same conversation", now=now,
            )

    for (kind, value), ident in clean.items():
        row = existing.get((kind, value))
        if row is None:
            session.add(
                CustomerIdentity(
                    domain_id=domain_id, customer_id=customer.id, kind=kind, value=value,
                    source=ident.source, verified=ident.verified, created_at=now,
                )
            )
        elif ident.verified and not row.verified:
            row.verified = True

    if display_name.strip() and not customer.display_name:
        customer.display_name = display_name.strip()[:255]
    customer.last_seen_at = now
    if session_id:
        if link is None:
            session.add(
                CustomerSession(
                    domain_id=domain_id, customer_id=customer.id, session_id=session_id[:64],
                    channel=channel[:32], trusted=trusted, first_at=now, last_at=now,
                    visitor=visitor[:64],
                )
            )
        else:
            link.customer_id = customer.id
            link.last_at = now
            link.trusted = link.trusted or trusted
            if channel and not link.channel:
                link.channel = channel[:32]
            if visitor and not link.visitor:
                link.visitor = visitor[:64]
    await session.flush()
    return customer


async def merge_customers(
    session: AsyncSession,
    domain_id: str,
    *,
    keep: Customer,
    merge: Customer,
    reason: str = "",
    now: datetime | None = None,
) -> CustomerMergeLog:
    """Move everything of ``merge`` onto ``keep`` and log it so it can be undone."""
    if keep.id == merge.id:
        raise CustomerError("cannot merge a customer into itself")
    if keep.domain_id != domain_id or merge.domain_id != domain_id:
        raise CustomerError("customers belong to another business")
    now = now or datetime.utcnow()
    moved = (
        await session.execute(select(CustomerIdentity).where(CustomerIdentity.customer_id == merge.id))
    ).scalars().all()
    moved_sessions = (
        await session.execute(select(CustomerSession).where(CustomerSession.customer_id == merge.id))
    ).scalars().all()
    moved_notes = (
        await session.execute(select(CustomerNote).where(CustomerNote.customer_id == merge.id))
    ).scalars().all()
    log = CustomerMergeLog(
        domain_id=domain_id,
        kept_id=keep.id,
        merged_id=merge.id,
        moved_identity_ids=[i.id for i in moved],
        merged_snapshot={
            "display_name": merge.display_name,
            "tags": list(merge.tags or []),
            "session_ids": [r.id for r in moved_sessions],
            "note_ids": [r.id for r in moved_notes],
        },
        reason=reason[:255],
        created_at=now,
    )
    for row in (*moved, *moved_sessions, *moved_notes):
        row.customer_id = keep.id
    if not keep.display_name and merge.display_name:
        keep.display_name = merge.display_name
    keep.tags = sorted(set(keep.tags or []) | set(merge.tags or []))
    if merge.first_seen_at and (not keep.first_seen_at or merge.first_seen_at < keep.first_seen_at):
        keep.first_seen_at = merge.first_seen_at
    if merge.last_seen_at and (not keep.last_seen_at or merge.last_seen_at > keep.last_seen_at):
        keep.last_seen_at = merge.last_seen_at
    merge.merged_into_id = keep.id
    session.add(log)
    await session.flush()
    return log


async def undo_merge(session: AsyncSession, domain_id: str, log_id: str, now: datetime | None = None) -> Customer:
    """Split a wrong merge: the merged customer gets its identities back."""
    log = await session.get(CustomerMergeLog, log_id)
    if log is None or log.domain_id != domain_id:
        raise CustomerError("merge not found")
    if log.undone_at is not None:
        raise CustomerError("merge already undone")
    merged = await session.get(Customer, log.merged_id)
    if merged is None:
        raise CustomerError("merged customer no longer exists")
    if log.moved_identity_ids:
        rows = (
            await session.execute(select(CustomerIdentity).where(CustomerIdentity.id.in_(log.moved_identity_ids)))
        ).scalars().all()
        for ident in rows:
            ident.customer_id = merged.id
    snap = log.merged_snapshot or {}
    for model, key in ((CustomerSession, "session_ids"), (CustomerNote, "note_ids")):
        ids = list(snap.get(key) or [])
        if ids:
            for row in (await session.execute(select(model).where(model.id.in_(ids)))).scalars().all():
                row.customer_id = merged.id
    merged.merged_into_id = None
    merged.display_name = snap.get("display_name", merged.display_name)
    merged.tags = list(snap.get("tags", merged.tags or []))
    log.undone_at = now or datetime.utcnow()
    await session.flush()
    return merged


async def get_customer(session: AsyncSession, domain_id: str, customer_id: str) -> Customer | None:
    """The live customer for an id (following merges), or None if it isn't this business's."""
    cust = await session.get(Customer, customer_id)
    if cust is None or cust.domain_id != domain_id:
        return None
    return await _live(session, cust)


async def identities_of(session: AsyncSession, customer_id: str) -> list[CustomerIdentity]:
    return list(
        (
            await session.execute(
                select(CustomerIdentity)
                .where(CustomerIdentity.customer_id == customer_id)
                .order_by(CustomerIdentity.created_at)
            )
        ).scalars().all()
    )


async def delete_customer(session: AsyncSession, domain_id: str, customer_id: str) -> bool:
    """Forget a customer completely (owner request / data-deletion request).

    Removes the record, every identity, conversation link and note, every record merged
    into it, and the merge log. (Chat transcripts are kept per conversation and are
    deleted separately with their sessions.)
    """
    root = await get_customer(session, domain_id, customer_id)
    if root is None:
        return False
    ids = {root.id}
    frontier = [root.id]
    while frontier:  # everything that was ever merged into this person
        children = (
            await session.execute(select(Customer.id).where(Customer.merged_into_id.in_(frontier)))
        ).scalars().all()
        frontier = [c for c in children if c not in ids]
        ids.update(frontier)
    await session.execute(delete(CustomerIdentity).where(CustomerIdentity.customer_id.in_(ids)))
    await session.execute(delete(CustomerSession).where(CustomerSession.customer_id.in_(ids)))
    await session.execute(delete(CustomerNote).where(CustomerNote.customer_id.in_(ids)))
    await session.execute(
        delete(CustomerMergeLog).where(
            (CustomerMergeLog.kept_id.in_(ids)) | (CustomerMergeLog.merged_id.in_(ids))
        )
    )
    await session.execute(
        Customer.__table__.update().where(Customer.id.in_(ids)).values(merged_into_id=None)
    )
    await session.execute(delete(Customer).where(Customer.id.in_(ids)))
    await session.flush()
    return True


__all__ = [
    "CHANNEL",
    "EMAIL",
    "PHONE",
    "CustomerError",
    "Identity",
    "channel_key",
    "delete_customer",
    "get_customer",
    "identities_of",
    "merge_customers",
    "normalize_email",
    "normalize_phone",
    "resolve_customer",
    "undo_merge",
]
