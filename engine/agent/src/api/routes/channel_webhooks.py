"""Fast provider webhooks that authenticate and queue inbound work."""

from __future__ import annotations

import hashlib
import hmac
import json
from datetime import datetime, timedelta
from typing import Any

import structlog
from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from fastapi.responses import PlainTextResponse
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from src.channels.providers import InboundCallback
from src.channels.registry import get_provider
from src.channels.telegram import TelegramProviderError
from src.channels.whatsapp.adapter import WhatsAppAdapter
from src.channels.whatsapp.cloud_routing import cloud_sender, cloud_text, split_cloud_payload
from src.channels.whatsapp.transport import WhatsAppCredential
from src.core.config import get_channel_settings, get_whatsapp_cloud_settings
from src.core.crypto import decrypt_credential
from src.models.channel import ChannelConnection, ChannelInboundEvent

router = APIRouter(prefix="/channel-webhooks", tags=["channel-webhooks"])
log = structlog.get_logger(__name__)


# --- App-level Meta WhatsApp Cloud webhook: one URL for every business's number -------


@router.get("/whatsapp-cloud", response_class=PlainTextResponse)
async def verify_cloud_app_webhook(
    hub_mode: str = Query(default="", alias="hub.mode"),
    hub_verify_token: str = Query(default="", alias="hub.verify_token"),
    hub_challenge: str = Query(default="", alias="hub.challenge"),
) -> PlainTextResponse:
    """Meta's subscription handshake for the app-wide callback URL."""
    expected = get_whatsapp_cloud_settings().VERIFY_TOKEN
    if (
        hub_mode != "subscribe"
        or not expected
        or not hmac.compare_digest(expected.encode(), hub_verify_token.encode())
    ):
        raise HTTPException(status_code=403, detail="verification failed")
    return PlainTextResponse(hub_challenge)


@router.post("/whatsapp-cloud", status_code=200)
async def receive_cloud_app_update(request: Request) -> Response:
    """Authenticate with the app secret, then queue each message for the connection that
    owns its phone number. Unknown numbers and receipts are acknowledged and dropped so
    Meta never retries them."""
    settings = get_whatsapp_cloud_settings()
    raw_body = await request.body()
    headers = {k.lower(): v for k, v in request.headers.items()}
    signature = headers.get("x-hub-signature-256", "")
    if not settings.APP_SECRET or not signature.startswith("sha256="):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    expected = "sha256=" + hmac.new(
        settings.APP_SECRET.encode(), raw_body, hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(expected, signature):
        raise HTTPException(status_code=401, detail="invalid webhook signature")
    try:
        payload = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="invalid provider update") from exc

    pieces = [p for p in split_cloud_payload(payload) if p.has_messages]
    if not pieces:
        return Response(status_code=200)
    async with request.app.state.db_sessionmaker() as session:
        connections = {
            pnid: await _cloud_connection(session, pnid)
            for pnid in {p.phone_number_id for p in pieces}
        }
        for piece in pieces:
            connection = connections.get(piece.phone_number_id)
            if connection is None or not connection.enabled:
                log.info(
                    "whatsapp_cloud_unrouted",
                    phone_number_id=piece.phone_number_id,
                    reason="unknown" if connection is None else "disabled",
                )
                continue
            message = piece.payload["entry"][0]["changes"][0]["value"]["messages"][0]
            event_id = str(message.get("id") or "")
            if not event_id:
                continue
            hold_until = await _debounce(session, connection.id, piece.payload)
            session.add(
                ChannelInboundEvent(
                    connection_id=connection.id,
                    provider_event_id=event_id,
                    payload=piece.payload,
                    next_attempt_at=hold_until,
                )
            )
            try:
                await session.commit()
            except IntegrityError:  # Meta redelivered a message we already queued
                await session.rollback()
    return Response(status_code=200)


async def _debounce(session: Any, connection_id: str, payload: dict[str, Any]) -> datetime | None:
    """Hold a text for a short quiet period and push back the same customer's still
    pending texts, so the worker can merge a burst into one turn."""
    seconds = get_channel_settings().INBOUND_DEBOUNCE_SECONDS
    sender = cloud_sender(payload)
    if seconds <= 0 or not sender or cloud_text(payload) is None:
        return None
    hold_until = datetime.utcnow() + timedelta(seconds=seconds)
    pending = (
        await session.execute(
            select(ChannelInboundEvent).where(
                ChannelInboundEvent.connection_id == connection_id,
                ChannelInboundEvent.status == "pending",
            )
        )
    ).scalars()
    for event in pending:
        if cloud_sender(event.payload) == sender and cloud_text(event.payload) is not None:
            event.next_attempt_at = hold_until
    return hold_until


async def _cloud_connection(session: Any, phone_number_id: str) -> ChannelConnection | None:
    """The one connection that owns this Meta number.

    ``provider_account_id`` is unique across all businesses, so a message can never be
    delivered to the wrong business. Rows created before that column existed are found
    by their encrypted credential once and backfilled; an ambiguous match is refused.
    """
    row = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.provider_account_id == phone_number_id,
            )
        )
    ).scalar_one_or_none()
    if row is not None:
        return row if row.status != "disconnected" else None

    legacy = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.provider_account_id.is_(None),
                ChannelConnection.status != "disconnected",
            )
        )
    ).scalars()
    matches = []
    for candidate in legacy:
        try:
            credential = WhatsAppCredential.from_token(
                decrypt_credential(candidate.credential_encrypted)
            )
        except Exception:  # noqa: BLE001 - one unreadable row must not block routing
            continue
        if credential.transport == "cloud" and credential.phone_number_id == phone_number_id:
            matches.append(candidate)
    if len(matches) != 1:
        if matches:
            log.error(
                "whatsapp_cloud_ambiguous_number",
                phone_number_id=phone_number_id,
                connection_ids=[m.id for m in matches],
            )
        return None
    matches[0].provider_account_id = phone_number_id
    await session.commit()
    return matches[0]


# --- Per-connection webhooks (Telegram, WAHA, and single-number Cloud setups) ---------


@router.get("/{provider_name}/{webhook_key}", response_class=PlainTextResponse)
async def verify_channel_webhook(
    provider_name: str,
    webhook_key: str,
    request: Request,
    hub_mode: str = Query(default="", alias="hub.mode"),
    hub_verify_token: str = Query(default="", alias="hub.verify_token"),
    hub_challenge: str = Query(default="", alias="hub.challenge"),
) -> PlainTextResponse:
    """Meta's one-time subscription handshake for a WhatsApp Cloud API webhook.

    Meta calls this URL with ``hub.mode=subscribe`` and the verify token typed into the
    app dashboard; echoing ``hub.challenge`` back proves we own the endpoint. The verify
    token is the connection's own webhook secret, compared in constant time.
    """
    if provider_name != "whatsapp" or hub_mode != "subscribe" or not hub_verify_token:
        raise HTTPException(status_code=403, detail="verification failed")
    async with request.app.state.db_sessionmaker() as lookup_session:
        connection = (
            await lookup_session.execute(
                select(ChannelConnection).where(ChannelConnection.webhook_key == webhook_key)
            )
        ).scalar_one_or_none()
    if connection is None or connection.provider != provider_name:
        raise HTTPException(status_code=403, detail="verification failed")
    secret = decrypt_credential(connection.webhook_secret_encrypted)
    if not secret or not hmac.compare_digest(secret.encode(), hub_verify_token.encode()):
        raise HTTPException(status_code=403, detail="verification failed")
    return PlainTextResponse(hub_challenge)


@router.post("/{provider_name}/{webhook_key}", status_code=200)
async def receive_channel_update(
    provider_name: str,
    webhook_key: str,
    request: Request,
    x_telegram_bot_api_secret_token: str | None = Header(default=None),
) -> Response:
    """Acknowledge immediately; the channel worker owns agent execution."""
    async with request.app.state.db_sessionmaker() as lookup_session:
        connection = (
            await lookup_session.execute(
                select(ChannelConnection).where(ChannelConnection.webhook_key == webhook_key)
            )
        ).scalar_one_or_none()
    if connection is None or connection.provider != provider_name:
        raise HTTPException(status_code=404, detail="webhook not found")

    raw_body = await request.body()
    token = decrypt_credential(connection.credential_encrypted)
    secret = decrypt_credential(connection.webhook_secret_encrypted)
    provider = get_provider(connection.provider)
    _verify_request(
        provider_name,
        provider,
        token,
        secret,
        raw_body,
        dict(request.headers),
        x_telegram_bot_api_secret_token,
    )
    try:
        payload = json.loads(raw_body)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="invalid provider update") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="invalid provider update")

    if isinstance(provider, WhatsAppAdapter):
        if status := provider.webhook_status(token, payload):
            await _record_whatsapp_status(request, connection.id, status)
            return Response(status_code=200)
        provider_event_id = provider.webhook_event_id(token, payload)
    else:
        provider_event_id = str(payload.get("update_id") or "")
    if not provider_event_id or not connection.enabled:
        return Response(status_code=200)

    await _acknowledge_telegram_callback(connection, payload, token, provider)
    async with request.app.state.db_sessionmaker() as session:
        session.add(
            ChannelInboundEvent(
                connection_id=connection.id,
                provider_event_id=provider_event_id,
                payload=payload,
            )
        )
        try:
            await session.commit()
        except IntegrityError:
            await session.rollback()
    return Response(status_code=200)


def _verify_request(
    provider_name: str,
    provider: Any,
    token: str,
    secret: str,
    raw_body: bytes,
    headers: dict[str, str],
    telegram_secret: str | None,
) -> None:
    if provider_name == "telegram":
        if not telegram_secret or not hmac.compare_digest(secret, telegram_secret):
            raise HTTPException(status_code=401, detail="invalid webhook secret")
        return
    if isinstance(provider, WhatsAppAdapter) and provider.verify_webhook(
        token, raw_body, headers, secret
    ):
        return
    raise HTTPException(status_code=401, detail="invalid webhook signature")


async def _record_whatsapp_status(
    request: Request, connection_id: str, identity: dict[str, str]
) -> None:
    status = identity.get("session_status", "")
    mapped = {
        "connected": "connected",
        "working": "connected",
        "verified": "verified",
        "pairing": "pairing",
        "disconnected": "disconnected",
        "attention": "attention",
    }.get(status, "pairing")
    async with request.app.state.db_sessionmaker() as session:
        connection = await session.get(ChannelConnection, connection_id)
        if connection is not None:
            connection.provider_identity = identity
            connection.status = mapped
            connection.last_error = (
                "" if mapped != "attention" else "WhatsApp pairing needs attention."
            )
            await session.commit()


async def _acknowledge_telegram_callback(
    connection: ChannelConnection,
    payload: dict[str, object],
    token: str,
    provider: Any,
) -> None:
    if connection.provider != "telegram":
        return
    inbound = get_provider("telegram").parse_update(payload)
    if not isinstance(inbound, InboundCallback):
        return
    decision = _approval_decision(inbound.data)
    try:
        await provider.answer_callback(
            token,
            inbound.callback_id,
            text="Decision received. Applying it now…" if decision else "Selection received.",
        )
    except TelegramProviderError as exc:
        log.info(
            "telegram_callback_acknowledgement_unavailable",
            connection_id=connection.id,
            status_code=exc.status_code,
        )
        return
    if decision is None or inbound.message_id is None:
        return
    try:
        await provider.edit_message(
            token,
            inbound.chat_id,
            inbound.message_id,
            "Approval received\n\nApplying this change now…"
            if decision == "approve"
            else "Rejection received\n\nCancelling this change now…",
            buttons=[],
        )
    except TelegramProviderError as exc:
        log.info(
            "telegram_callback_card_update_unavailable",
            connection_id=connection.id,
            status_code=exc.status_code,
        )


async def _acknowledge_callback(connection: ChannelConnection, payload: dict[str, object]) -> None:
    """Compatibility entry point used by callback-acknowledgement tests."""
    token = decrypt_credential(connection.credential_encrypted)
    provider = get_provider("telegram")
    await _acknowledge_telegram_callback(connection, payload, token, provider)


def _approval_decision(callback_data: str) -> str | None:
    parts = callback_data.split(":")
    if len(parts) == 3 and parts[0] == "approval" and parts[2] in {"approve", "reject"}:
        return parts[2]
    return None
