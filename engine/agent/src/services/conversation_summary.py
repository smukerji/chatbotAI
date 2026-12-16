"""Conversation summaries and open items.

Once a conversation has been quiet for a while, one small model call writes a short
summary of it (what the customer wanted, what the assistant did, the outcome) and lists
anything left unresolved as open items. A later conversation that settles an open item
closes it. Summaries and open items feed the returning-customer brief and the owner's
Customers tab.

The engine scales to zero, so nothing runs on a timer here: a sweep is scheduled after
every turn (it only picks conversations that are already quiet), and a key-protected
endpoint runs the same sweep so an external scheduler can call it. Summarising never
delays or breaks a live reply.
"""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog
from rapidfuzz import fuzz
from sqlalchemy import or_, select

from src.models.chat_message import ChatMessage
from src.models.customer import OPEN_ITEM, CustomerNote, CustomerSession
from src.services.customer_memory import add_note, clean_message_text
from src.services.customers import get_customer

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

log = structlog.get_logger(__name__)

IDLE_MINUTES = 30
SWEEP_LIMIT = 3
MAX_MESSAGES = 60
MAX_SUMMARY_CHARS = 600
MAX_OPEN_ITEMS = 3
_MSG_CHARS = 500
_SAME_ITEM = 88
_RESUME_PREFIX = "[Resumed session with decision:"
_sweeping = asyncio.Lock()
_background: set[asyncio.Task[Any]] = set()

PROMPT = """You write the record a business keeps of one conversation with a customer.

Still-open items for this customer from earlier conversations (numbered):
{open_items}

Conversation (oldest first):
<<<
{transcript}
>>>

Reply with JSON only:
{{"summary": "...", "open_items": ["..."], "resolved": [<numbers>]}}

- "summary": 1-3 short sentences, third person, past tense: what the customer wanted, what \
the assistant did, and the outcome (e.g. "Asked about 2-bedroom rentals in Park Street; \
booked a viewing for Sun 20 Dec at 2pm, waiting for the owner's approval."). Include exact \
dates, items and amounts exactly as written (never add a currency or unit that wasn't said). No contact details.
- "open_items": things still unresolved at the END of this conversation that someone should \
follow up (a question the assistant couldn't answer, a quote or callback promised, a booking \
waiting for approval, the customer said they'd decide later). At most {limit}. Each one short \
and specific. [] if nothing is open.
- "resolved": numbers of the earlier open items this conversation settled. [] if none.
Only use what is in the conversation. Never invent details."""


def _parse(raw: str) -> dict[str, Any]:
    match = re.search(r"\{.*\}", raw or "", re.S)
    try:
        data = json.loads(match.group(0)) if match else {}
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _clean_list(value: Any, limit: int, max_chars: int = 200) -> list[str]:
    if not isinstance(value, list):
        return []
    out = []
    for item in value[:limit]:
        if isinstance(item, str) and (text := " ".join(item.split())[:max_chars]):
            out.append(text)
    return out


def _key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


async def _transcript(session: AsyncSession, session_id: str) -> tuple[str, datetime | None]:
    rows = (
        await session.execute(
            select(ChatMessage)
            .where(ChatMessage.session_id == session_id)
            .order_by(ChatMessage.created_at.desc())
            .limit(MAX_MESSAGES)
        )
    ).scalars().all()
    lines = []
    newest = rows[0].created_at if rows else None
    for m in reversed(rows):
        text = (m.text or "").strip()
        if not text or text.startswith(_RESUME_PREFIX):
            continue
        if m.role == "user":
            text = clean_message_text(text)
        if text:
            who = "Customer" if m.role == "user" else "Assistant"
            lines.append(f"{who}: {' '.join(text.split())[:_MSG_CHARS]}")
    return "\n".join(lines), newest


async def open_items(session: AsyncSession, customer_id: str) -> list[CustomerNote]:
    return list(
        (
            await session.execute(
                select(CustomerNote)
                .where(
                    CustomerNote.customer_id == customer_id,
                    CustomerNote.kind == OPEN_ITEM,
                    CustomerNote.resolved_at.is_(None),
                )
                .order_by(CustomerNote.created_at.desc())
            )
        ).scalars()
    )


async def _ask_model(prompt: str) -> dict[str, Any] | None:
    from src.services.customer_facts import _model_spec

    spec = _model_spec()
    if spec is None:
        return None
    from src.core.llm import get_chat_model

    model = get_chat_model(spec[0], spec[1], temperature=0)
    reply = await model.ainvoke(prompt)
    content = reply.content if isinstance(reply.content, str) else json.dumps(reply.content)
    return _parse(content)


async def summarize_session(session: AsyncSession, link: CustomerSession, now: datetime | None = None) -> bool:
    """Summarise one conversation and update the customer's open items. True when stored."""
    now = now or datetime.utcnow()
    transcript, newest = await _transcript(session, link.session_id)
    if not transcript:
        link.summarized_upto = link.last_at
        return False
    customer = await get_customer(session, link.domain_id, link.customer_id)
    if customer is None:
        return False
    still_open = await open_items(session, customer.id)
    listed = "\n".join(f"{i}. {n.text}" for i, n in enumerate(still_open, 1)) or "(none)"
    data = await _ask_model(PROMPT.format(open_items=listed, transcript=transcript, limit=MAX_OPEN_ITEMS))
    if data is None:
        return False
    summary = " ".join(str(data.get("summary") or "").split())[:MAX_SUMMARY_CHARS]
    if not summary:
        return False
    link.summary = summary
    link.summary_at = now
    link.summarized_upto = max(d for d in (newest, link.last_at) if d is not None)

    resolved = data.get("resolved") if isinstance(data.get("resolved"), list) else []
    for n in resolved:
        if isinstance(n, int) and 1 <= n <= len(still_open):
            still_open[n - 1].resolved_at = now
    # Items this same conversation raised before are replaced by the fresh list.
    for item in still_open:
        if item.session_id == link.session_id and item.resolved_at is None:
            await session.delete(item)
    keep = [i for i in still_open if i.session_id != link.session_id and i.resolved_at is None]
    for text in _clean_list(data.get("open_items"), MAX_OPEN_ITEMS):
        if any(fuzz.token_set_ratio(_key(text), _key(i.text)) >= _SAME_ITEM for i in keep):
            continue
        note = await add_note(
            session, customer, kind=OPEN_ITEM, text=text, source="system",
            verified=link.trusted, session_id=link.session_id, now=now,
        )
        if note is not None:
            keep.append(note)
    await session.flush()
    return True


async def due_sessions(
    session: AsyncSession, *, idle_minutes: int = IDLE_MINUTES, limit: int = SWEEP_LIMIT,
    now: datetime | None = None, domain_id: str | None = None,
) -> list[CustomerSession]:
    """Conversations quiet for ``idle_minutes`` whose newest messages aren't summarised yet."""
    now = now or datetime.utcnow()
    query = (
        select(CustomerSession)
        .where(
            CustomerSession.last_at <= now - timedelta(minutes=idle_minutes),
            or_(
                CustomerSession.summarized_upto.is_(None),
                CustomerSession.summarized_upto < CustomerSession.last_at,
            ),
        )
        .order_by(CustomerSession.last_at.desc())
        .limit(limit)
    )
    if domain_id:
        query = query.where(CustomerSession.domain_id == domain_id)
    return list((await session.execute(query)).scalars())


async def sweep(*, idle_minutes: int = IDLE_MINUTES, limit: int = SWEEP_LIMIT, domain_id: str | None = None) -> int:
    """Summarise up to ``limit`` quiet conversations. Returns how many were summarised."""
    from src.core.db import get_sessionmaker

    if _sweeping.locked():
        return 0
    done = 0
    async with _sweeping, get_sessionmaker()() as session:
        for link in await due_sessions(session, idle_minutes=idle_minutes, limit=limit, domain_id=domain_id):
            try:
                if await summarize_session(session, link):
                    done += 1
                await session.commit()
            except Exception as exc:  # one bad conversation must not stop the rest
                await session.rollback()
                log.warning("conversation_summary_failed", session_id=link.session_id, error=str(exc)[:200])
    if done:
        log.info("conversation_summaries_written", count=done)
    return done


def schedule_sweep() -> None:
    """Fire-and-forget sweep after a turn (no-op when one is already running)."""
    from src.services.customer_facts import _model_spec

    if _model_spec() is None or _sweeping.locked():
        return

    async def _run() -> None:
        try:
            await sweep()
        except Exception as exc:
            log.warning("conversation_sweep_failed", error=str(exc)[:200])

    task = asyncio.create_task(_run())
    _background.add(task)
    task.add_done_callback(_background.discard)
