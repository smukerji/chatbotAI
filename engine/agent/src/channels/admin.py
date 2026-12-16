"""Channel administration and deployment activation use cases."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException
from sqlalchemy import func, select

from src.channels.registry import get_provider
from src.channels.whatsapp.adapter import WhatsAppAdapter
from src.channels.whatsapp.transport import WhatsAppCredential, WhatsAppTransportError
from src.core.config import get_channel_settings
from src.core.crypto import decrypt_credential, encrypt_credential
from src.core.security import hash_public_secret
from src.models.channel import ChannelConnection, ChannelInvite, ChannelParticipant
from src.schemas.channel import (
    ChannelConnectionCreate,
    ChannelConnectionResponse,
    ChannelConnectionUpdate,
    ChannelInviteCreate,
    ChannelInviteResponse,
    CreatedChannelInviteResponse,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


def webhook_url(connection: ChannelConnection) -> str:
    provider_name = getattr(connection, "provider", "telegram")
    base_url = get_channel_settings().webhook_base_url
    if not base_url:
        raise ValueError(
            f"{provider_name.title()} needs a public HTTPS webhook URL. Set "
            "CHANNEL_WEBHOOK_BASE_URL to the "
            "public Agent Harness origin, restart Harness, then publish again. Telegram cannot "
            "reach localhost; neither can other providers."
        )
    if not base_url.startswith("https://"):
        raise ValueError(
            f"CHANNEL_WEBHOOK_BASE_URL must use HTTPS because {provider_name.title()} "
            "cannot call HTTP"
        )
    return f"{base_url}/api/v1/channel-webhooks/{provider_name}/{connection.webhook_key}"


async def create_connection(
    session: AsyncSession, *, domain: str, actor_id: str, data: ChannelConnectionCreate
) -> ChannelConnection:
    provider = get_provider(data.provider)
    if data.provider == "telegram":
        if not data.bot_token:
            raise HTTPException(status_code=422, detail="a Telegram bot token is required")
        identity = await provider.verify_token(data.bot_token)
        credential = data.bot_token
        display_name = data.display_name or identity.get("first_name", "Telegram bot")
        status = "verified"
    elif data.provider == "whatsapp":
        if data.transport not in {"", "waha"}:
            raise HTTPException(
                status_code=422, detail="only the WAHA WhatsApp transport is available"
            )
        existing = (
            await session.execute(
                select(ChannelConnection).where(
                    ChannelConnection.domain == domain,
                    ChannelConnection.provider == "whatsapp",
                    ChannelConnection.status != "disconnected",
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            raise HTTPException(
                status_code=409,
                detail="this domain already has a WhatsApp connection; reconnect or disconnect it first",
            )
        identity = {"transport": "waha", "session_status": "pairing"}
        credential = WhatsAppCredential(transport="waha", session="").to_token()
        display_name = data.display_name or "WhatsApp assistant"
        status = "pairing"
    else:
        raise HTTPException(status_code=422, detail="this provider is not available")
    connection = ChannelConnection(
        domain=domain,
        provider=data.provider,
        display_name=display_name,
        credential_encrypted=encrypt_credential(credential),
        webhook_secret_encrypted=encrypt_credential(secrets.token_urlsafe(32)),
        provider_identity=identity,
        draft_config=data.config.model_dump(),
        created_by=actor_id,
        status=status,
        last_verified_at=datetime.utcnow() if status == "verified" else None,
    )
    session.add(connection)
    await session.flush()
    if data.provider == "whatsapp":
        connection.credential_encrypted = encrypt_credential(
            WhatsAppCredential(transport="waha", session=f"harness-{connection.id[:12]}").to_token()
        )
    return connection


async def update_connection(
    connection: ChannelConnection, data: ChannelConnectionUpdate
) -> ChannelConnection:
    if data.display_name is not None:
        connection.display_name = data.display_name
    if data.config is not None:
        connection.draft_config = data.config.model_dump()
    if data.enabled is not None:
        connection.draft_enabled = data.enabled
    return connection


async def verify_connection(connection: ChannelConnection) -> ChannelConnection:
    token = decrypt_credential(connection.credential_encrypted)
    provider = get_provider(connection.provider)
    identity = await provider.verify_token(token)
    if connection.provider == "whatsapp":
        connection.provider_identity = identity
        connection.last_verified_at = datetime.utcnow()
        if identity.get("session_status") not in {"connected", "working", "verified"}:
            connection.status = "pairing"
            connection.last_error = (
                "Scan the QR code or use a pairing code to finish linking WhatsApp."
            )
            return connection
        connection.status = "connected" if connection.enabled else "verified"
        connection.last_error = ""
        return connection
    # A previous Web App button can remain visible in Telegram until the bot
    # explicitly replaces it. Keep this operational fix narrow: an invalid
    # profile draft must not make a healthy credential verification fail.
    profile_warning = ""
    try:
        await provider.restore_command_menu(token)
    except (RuntimeError, ValueError) as exc:
        # The bot token and webhook are enough to receive and answer messages.
        # Telegram can rate-limit profile/menu changes for hours, so never make
        # a healthy bot unavailable because this optional refresh was deferred.
        profile_warning = f"Bot profile refresh is deferred: {exc}"
    if connection.enabled or connection.draft_enabled:
        # ngrok hostnames change between local sessions. Re-registering here
        # makes Verify bot a real reconnect action rather than just getMe.
        await provider.register_webhook(
            token,
            url=webhook_url(connection),
            secret=decrypt_credential(connection.webhook_secret_encrypted),
        )
    connection.provider_identity = identity
    # A channel that has already been published has a safe live configuration
    # to restore. Credential and webhook recovery are immediate operations;
    # draft presentation/capability edits remain publish-gated.
    if connection.draft_enabled and connection.live_revision > 0:
        connection.enabled = True
        connection.status = "connected"
    else:
        connection.status = "verified"
    connection.last_error = profile_warning
    connection.last_verified_at = datetime.utcnow()
    return connection


async def rotate_connection_token(connection: ChannelConnection, token: str) -> ChannelConnection:
    """Verify a replacement before replacing the encrypted operational secret."""
    if connection.provider != "telegram":
        raise RuntimeError("token rotation is only available for Telegram bots")
    provider = get_provider(connection.provider)
    identity = await provider.verify_token(token)
    await provider.restore_command_menu(token)
    connection.credential_encrypted = encrypt_credential(token)
    connection.provider_identity = identity
    connection.status = "verified"
    connection.last_error = ""
    connection.last_verified_at = datetime.utcnow()
    return connection


async def start_whatsapp_pairing(connection: ChannelConnection, *, phone: str | None = None) -> Any:
    """Create or refresh a WAHA pairing challenge for an existing connection."""
    if connection.provider != "whatsapp":
        raise RuntimeError("pairing is only available for WhatsApp connections")
    provider = get_provider(connection.provider)
    if not isinstance(provider, WhatsAppAdapter):
        raise RuntimeError("the WhatsApp provider is unavailable")
    token = decrypt_credential(connection.credential_encrypted)
    credential = WhatsAppCredential.from_token(token)
    # Older WhatsApp connection rows were persisted before the stable WAHA
    # session name was assigned. Backfill it when pairing is requested so those
    # rows can recover without forcing an operator to recreate the channel.
    if not credential.session:
        credential = WhatsAppCredential(
            transport="waha",
            session=f"harness-{connection.id[:12]}",
        )
        token = credential.to_token()
        connection.credential_encrypted = encrypt_credential(token)
        connection.provider_identity = {
            "transport": "waha",
            "session": credential.session,
            "session_status": "pairing",
        }
    secret = decrypt_credential(connection.webhook_secret_encrypted)
    url = webhook_url(connection)
    if phone:
        return await provider.request_pairing_code(
            token, webhook_url=url, secret=secret, phone=phone
        )
    return await provider.start_pairing(token, webhook_url=url, secret=secret)


async def disconnect_connection(connection: ChannelConnection) -> None:
    """Make a connection inert while retaining non-secret operational history."""
    if connection.provider == "whatsapp" and connection.credential_encrypted:
        provider = get_provider(connection.provider)
        if isinstance(provider, WhatsAppAdapter):
            await provider.disconnect(decrypt_credential(connection.credential_encrypted))
    connection.enabled = False
    connection.draft_enabled = False
    connection.status = "disconnected"
    connection.credential_encrypted = ""


async def activate_domain_channels(
    session: AsyncSession, *, domain: str, revision: int, snapshot: dict[str, Any]
) -> None:
    """Promote published channel presentation and safely register webhooks.

    A Telegram failure does not roll back a valid domain publish. The channel
    remains disabled and surfaces an actionable health error in Studio.
    """
    desired = {item["id"]: item for item in snapshot.get("channels", [])}
    connections = (
        (await session.execute(select(ChannelConnection).where(ChannelConnection.domain == domain)))
        .scalars()
        .all()
    )
    for connection in connections:
        config = desired.get(connection.id)
        if not config or not config.get("enabled"):
            connection.enabled = False
            continue
        try:
            token = decrypt_credential(connection.credential_encrypted)
            secret = decrypt_credential(connection.webhook_secret_encrypted)
            provider = get_provider(connection.provider)
            live_config = dict(config.get("config") or {})
            live_config["display_name"] = config.get("display_name", connection.display_name)
            await provider.register_webhook(token, url=webhook_url(connection), secret=secret)
        except (RuntimeError, ValueError, WhatsAppTransportError) as exc:
            connection.enabled = False
            connection.status = "attention"
            connection.last_error = str(exc)
            continue
        profile_warning = ""
        try:
            await provider.update_profile(token, live_config)
        except (RuntimeError, ValueError, WhatsAppTransportError) as exc:
            # Webhook registration is the delivery readiness gate. A profile
            # update is cosmetic and can be retried after Telegram's rate
            # limit without taking an already-reachable bot offline.
            profile_warning = f"Bot profile refresh is deferred: {exc}"
        connection.live_config = live_config
        connection.live_revision = revision
        connection.enabled = True
        connection.status = "connected"
        connection.last_error = profile_warning


async def create_invite(
    session: AsyncSession,
    *,
    connection: ChannelConnection,
    actor_id: str,
    data: ChannelInviteCreate,
) -> CreatedChannelInviteResponse:
    is_team = data.invite_type == "team"
    expires_at = data.expires_at or datetime.now(UTC).replace(tzinfo=None) + timedelta(
        days=30 if is_team else 7
    )
    max_uses = data.max_uses or (25 if is_team else 1)
    token = secrets.token_urlsafe(18)
    invite = ChannelInvite(
        connection_id=connection.id,
        token_hash=hash_public_secret(token),
        label=data.label or ("Team invite" if is_team else "Individual invite"),
        max_uses=max_uses,
        expires_at=expires_at,
        created_by=actor_id,
    )
    session.add(invite)
    await session.flush()
    username = connection.provider_identity.get("username", "")
    deep_link = f"https://t.me/{username}?start={token}" if username else ""
    return CreatedChannelInviteResponse(
        **invite_response(invite).model_dump(),
        start_token=token,
        deep_link=deep_link,
    )


def invite_response(invite: ChannelInvite) -> ChannelInviteResponse:
    return ChannelInviteResponse(
        id=invite.id,
        label=invite.label,
        invite_type="team" if invite.max_uses > 1 else "individual",
        revoked=invite.revoked,
        max_uses=invite.max_uses,
        use_count=invite.use_count,
        expires_at=invite.expires_at,
        created_at=invite.created_at,
    )


async def connection_response(
    session: AsyncSession, connection: ChannelConnection
) -> ChannelConnectionResponse:
    count, last_activity = (
        await session.execute(
            select(
                func.count(ChannelParticipant.id), func.max(ChannelParticipant.last_activity_at)
            ).where(ChannelParticipant.connection_id == connection.id)
        )
    ).one()
    return ChannelConnectionResponse(
        id=connection.id,
        domain=connection.domain,
        provider=connection.provider,
        display_name=connection.display_name,
        status=connection.status,
        draft_enabled=connection.draft_enabled,
        enabled=connection.enabled,
        provider_identity=connection.provider_identity or {},
        draft_config=connection.draft_config or {},
        live_config=connection.live_config or {},
        live_revision=connection.live_revision,
        last_verified_at=connection.last_verified_at,
        last_inbound_at=connection.last_inbound_at,
        last_error=connection.last_error,
        participant_count=count or 0,
        last_activity_at=last_activity,
        created_at=connection.created_at,
        updated_at=connection.updated_at,
    )
