"""Database-backed worker for channel delivery and agent turns."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import or_, select
from sqlalchemy.exc import OperationalError

from src.channels.dispatch import process_inbound_event
from src.channels.whatsapp.cloud_routing import cloud_sender, cloud_text, with_text
from src.core.config import get_channel_settings
from src.core.db import get_sessionmaker
from src.models.channel import ChannelInboundEvent

if TYPE_CHECKING:
    from src.agents.runtime import AgentRuntime

log = structlog.get_logger(__name__)


async def claim_next_event() -> ChannelInboundEvent | None:
    """Claim once, using a row lock so worker replicas cannot double-run it."""
    async with get_sessionmaker()() as session:
        now = datetime.utcnow()
        event = (
            await session.execute(
                select(ChannelInboundEvent)
                .where(
                    ChannelInboundEvent.status.in_(("pending", "retry")),
                    or_(
                        ChannelInboundEvent.next_attempt_at.is_(None),
                        ChannelInboundEvent.next_attempt_at <= now,
                    ),
                )
                .order_by(ChannelInboundEvent.created_at)
                .with_for_update(skip_locked=True)
                .limit(1)
            )
        ).scalar_one_or_none()
        if event is None:
            return None
        await _absorb_burst(session, event, now)
        event.status = "processing"
        event.locked_at = now
        event.attempts += 1
        await session.commit()
        return event


async def _absorb_burst(session: Any, event: ChannelInboundEvent, now: datetime) -> None:
    """Fold the same customer's other waiting WhatsApp texts into ``event`` so a quick
    burst ("hi" / "I want" / "to book") gets one answer instead of three."""
    first_text = cloud_text(event.payload)
    sender = cloud_sender(event.payload)
    if first_text is None or not sender:
        return
    siblings = (
        await session.execute(
            select(ChannelInboundEvent)
            .where(
                ChannelInboundEvent.connection_id == event.connection_id,
                ChannelInboundEvent.status == "pending",
                ChannelInboundEvent.id != event.id,
                ChannelInboundEvent.created_at >= event.created_at,
            )
            .order_by(ChannelInboundEvent.created_at)
            .with_for_update(skip_locked=True)
        )
    ).scalars()
    parts = [first_text]
    for sibling in siblings:
        text = cloud_text(sibling.payload)
        if text is None or cloud_sender(sibling.payload) != sender:
            continue
        parts.append(text)
        sibling.status = "merged"
        sibling.processed_at = now
        sibling.last_error = f"merged into {event.id}"
    if len(parts) > 1:
        event.payload = with_text(event.payload, "\n".join(parts))
        log.info("channel_burst_merged", event_id=event.id, messages=len(parts))


async def process_once(runtime: AgentRuntime) -> bool:
    event = await claim_next_event()
    if event is None:
        return False
    event_id = event.id
    async with get_sessionmaker()() as session:
        live_event = await session.get(ChannelInboundEvent, event_id)
        if live_event is None:
            return True
        try:
            await process_inbound_event(session, live_event, runtime)
        except Exception as exc:
            # A failed flush leaves the transaction unusable. Roll back before
            # loading the event again to record its retry state.
            await session.rollback()
            live_event = await session.get(ChannelInboundEvent, event_id)
            if live_event is None:
                return True
            max_attempts = get_channel_settings().MAX_DELIVERY_ATTEMPTS
            if not _is_retryable_delivery_error(exc) or live_event.attempts >= max_attempts:
                live_event.status = "dead_letter"
                # One stable event name for log-based alerts (Cloud Logging / Sentry).
                log.error(
                    "channel_event_dead_letter",
                    event_id=live_event.id,
                    connection_id=live_event.connection_id,
                    error_type=type(exc).__name__,
                    hint=(
                        "provider token expired or revoked; reconnect the channel"
                        if "190" in str(exc) or "Authentication" in str(exc)
                        else ""
                    ),
                )
            else:
                live_event.status = "retry"
                live_event.next_attempt_at = datetime.now(UTC).replace(tzinfo=None) + timedelta(
                    seconds=min(60, 2**live_event.attempts)
                )
            live_event.last_error = type(exc).__name__
            log.exception(
                "channel_event_failed", event_id=live_event.id, attempts=live_event.attempts
            )
        else:
            live_event.status = "completed"
            live_event.processed_at = datetime.utcnow()
            live_event.last_error = ""
        await session.commit()
    return True


def _is_retryable_delivery_error(exc: Exception) -> bool:
    """Retry only a failure that can plausibly succeed without changing input."""
    provider_retry = getattr(exc, "is_transient", False)
    return bool(provider_retry) or isinstance(exc, (OSError, TimeoutError, OperationalError))


async def run_channel_worker(runtime: AgentRuntime) -> None:
    settings = get_channel_settings()
    while True:
        did_work = await process_once(runtime)
        if not did_work:
            await asyncio.sleep(settings.WORKER_POLL_SECONDS)
