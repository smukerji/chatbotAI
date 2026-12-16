"""Domain-scoped messaging channel administration routes."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep  # noqa: TC001 - FastAPI resolves annotations
from src.channels.admin import (
    connection_response,
    create_connection,
    create_invite,
    disconnect_connection,
    invite_response,
    rotate_connection_token,
    start_whatsapp_pairing,
    update_connection,
    verify_connection,
    webhook_url,
)
from src.channels.providers import PROVIDER_LIBRARY
from src.models.channel import (
    ChannelConnection,
    ChannelDelivery,
    ChannelInvite,
    ChannelParticipant,
)
from src.schemas.channel import (
    ChannelConnectionCreate,
    ChannelConnectionResponse,
    ChannelConnectionUpdate,
    ChannelDeliveryResponse,
    ChannelInviteCreate,
    ChannelInviteResponse,
    ChannelPairingChallengeResponse,
    ChannelPairingCodeRequest,
    ChannelParticipantResponse,
    ChannelTokenRotate,
    ChannelVerifyResponse,
    CreatedChannelInviteResponse,
    ProviderDescriptor,
)

router = APIRouter(prefix="/domains/{domain}/channels", tags=["channels"])


def _authorize(domain: str, user: CurrentUser) -> None:
    if not user.can_administer(domain):
        raise HTTPException(status_code=403, detail=f"not authorized for domain {domain!r}")


async def _connection(session: SessionDep, domain: str, connection_id: str) -> ChannelConnection:
    connection = await session.get(ChannelConnection, connection_id)
    if connection is None or connection.domain != domain:
        raise HTTPException(status_code=404, detail="channel connection not found")
    return connection


@router.get("/providers", response_model=list[ProviderDescriptor])
async def list_providers(domain: str, user: CurrentUser) -> list[ProviderDescriptor]:
    _authorize(domain, user)
    return [ProviderDescriptor(**item) for item in PROVIDER_LIBRARY]


@router.get("", response_model=list[ChannelConnectionResponse])
async def list_channels(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[ChannelConnectionResponse]:
    _authorize(domain, user)
    connections = (
        (
            await session.execute(
                select(ChannelConnection)
                .where(ChannelConnection.domain == domain)
                .order_by(ChannelConnection.created_at)
            )
        )
        .scalars()
        .all()
    )
    return [await connection_response(session, connection) for connection in connections]


@router.post("", response_model=ChannelConnectionResponse, status_code=201)
async def connect_channel(
    domain: str, data: ChannelConnectionCreate, user: CurrentUser, session: SessionDep
) -> ChannelConnectionResponse:
    _authorize(domain, user)
    connection = await create_connection(session, domain=domain, actor_id=user.id, data=data)
    response = await connection_response(session, connection)
    await session.commit()
    return response


@router.patch("/{connection_id}", response_model=ChannelConnectionResponse)
async def edit_channel(
    domain: str,
    connection_id: str,
    data: ChannelConnectionUpdate,
    user: CurrentUser,
    session: SessionDep,
) -> ChannelConnectionResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    await update_connection(connection, data)
    response = await connection_response(session, connection)
    await session.commit()
    return response


@router.post("/{connection_id}/verify", response_model=ChannelVerifyResponse)
async def verify_channel(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> ChannelVerifyResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    try:
        await verify_connection(connection)
        url = webhook_url(connection) if connection.draft_enabled else ""
    except (RuntimeError, ValueError) as exc:
        connection.status = "attention"
        connection.last_error = str(exc)
        await session.commit()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await session.commit()
    return ChannelVerifyResponse(
        status=connection.status, provider_identity=connection.provider_identity, webhook_url=url
    )


@router.post("/{connection_id}/rotate-token", response_model=ChannelVerifyResponse)
async def rotate_channel_token(
    domain: str,
    connection_id: str,
    data: ChannelTokenRotate,
    user: CurrentUser,
    session: SessionDep,
) -> ChannelVerifyResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    try:
        await rotate_connection_token(connection, data.bot_token)
    except RuntimeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await session.commit()
    return ChannelVerifyResponse(
        status=connection.status, provider_identity=connection.provider_identity
    )


@router.post("/{connection_id}/pairing", response_model=ChannelPairingChallengeResponse)
async def refresh_channel_pairing(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> ChannelPairingChallengeResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    try:
        challenge = await start_whatsapp_pairing(connection)
    except (RuntimeError, ValueError) as exc:
        connection.status = "attention"
        connection.last_error = str(exc)
        await session.commit()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    connection.status = "pairing"
    connection.last_error = ""
    await session.commit()
    return ChannelPairingChallengeResponse(
        status=challenge.status,
        qr_png_base64=challenge.qr_png_base64,
        pairing_code=challenge.pairing_code,
        expires_in_seconds=challenge.expires_in_seconds,
        provider_identity=connection.provider_identity,
    )


@router.post("/{connection_id}/pairing/code", response_model=ChannelPairingChallengeResponse)
async def request_channel_pairing_code(
    domain: str,
    connection_id: str,
    data: ChannelPairingCodeRequest,
    user: CurrentUser,
    session: SessionDep,
) -> ChannelPairingChallengeResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    try:
        challenge = await start_whatsapp_pairing(connection, phone=data.phone)
    except (RuntimeError, ValueError) as exc:
        connection.status = "attention"
        connection.last_error = str(exc)
        await session.commit()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    connection.status = "pairing"
    connection.last_error = ""
    await session.commit()
    return ChannelPairingChallengeResponse(
        status=challenge.status,
        qr_png_base64=challenge.qr_png_base64,
        pairing_code=challenge.pairing_code,
        expires_in_seconds=challenge.expires_in_seconds,
        provider_identity=connection.provider_identity,
    )


@router.delete("/{connection_id}", status_code=204)
async def disconnect_channel(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> None:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    # Retain invitation and delivery audit records while making the channel
    # unable to receive or send further work. WhatsApp also logs out the
    # paired WAHA session before the encrypted credential is cleared.
    try:
        await disconnect_connection(connection)
    except RuntimeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    # Keep the webhook secret so an already-registered Telegram webhook can be
    # acknowledged while disabled. This prevents provider retry storms; no work
    # is queued until a verified credential is connected and published again.
    await session.commit()


@router.post(
    "/{connection_id}/invites", response_model=CreatedChannelInviteResponse, status_code=201
)
async def create_channel_invite(
    domain: str,
    connection_id: str,
    data: ChannelInviteCreate,
    user: CurrentUser,
    session: SessionDep,
) -> CreatedChannelInviteResponse:
    _authorize(domain, user)
    connection = await _connection(session, domain, connection_id)
    if connection.provider != "telegram":
        raise HTTPException(status_code=422, detail="invites are only available for Telegram")
    response = await create_invite(session, connection=connection, actor_id=user.id, data=data)
    await session.commit()
    return response


@router.get("/{connection_id}/invites", response_model=list[ChannelInviteResponse])
async def list_channel_invites(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> list[ChannelInviteResponse]:
    _authorize(domain, user)
    await _connection(session, domain, connection_id)
    invites = (
        (
            await session.execute(
                select(ChannelInvite)
                .where(ChannelInvite.connection_id == connection_id)
                .order_by(ChannelInvite.created_at.desc())
            )
        )
        .scalars()
        .all()
    )
    return [invite_response(invite) for invite in invites]


@router.post("/{connection_id}/invites/{invite_id}/revoke", response_model=ChannelInviteResponse)
async def revoke_channel_invite(
    domain: str, connection_id: str, invite_id: str, user: CurrentUser, session: SessionDep
) -> ChannelInviteResponse:
    _authorize(domain, user)
    await _connection(session, domain, connection_id)
    invite = await session.get(ChannelInvite, invite_id)
    if invite is None or invite.connection_id != connection_id:
        raise HTTPException(status_code=404, detail="channel invite not found")
    invite.revoked = True
    response = invite_response(invite)
    await session.commit()
    return response


@router.get("/{connection_id}/participants", response_model=list[ChannelParticipantResponse])
async def list_participants(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> list[ChannelParticipantResponse]:
    _authorize(domain, user)
    await _connection(session, domain, connection_id)
    participants = (
        (
            await session.execute(
                select(ChannelParticipant)
                .where(ChannelParticipant.connection_id == connection_id)
                .order_by(ChannelParticipant.last_activity_at.desc())
            )
        )
        .scalars()
        .all()
    )
    return [
        ChannelParticipantResponse(
            id=item.id,
            display_name=item.display_name,
            provider_user_id=item.provider_user_id,
            provider_chat_id=item.provider_chat_id,
            blocked=item.blocked,
            enrolled_at=item.enrolled_at,
            last_activity_at=item.last_activity_at,
        )
        for item in participants
    ]


@router.get("/{connection_id}/deliveries", response_model=list[ChannelDeliveryResponse])
async def list_deliveries(
    domain: str, connection_id: str, user: CurrentUser, session: SessionDep
) -> list[ChannelDeliveryResponse]:
    _authorize(domain, user)
    await _connection(session, domain, connection_id)
    deliveries = (
        (
            await session.execute(
                select(ChannelDelivery)
                .where(ChannelDelivery.connection_id == connection_id)
                .order_by(ChannelDelivery.created_at.desc())
                .limit(100)
            )
        )
        .scalars()
        .all()
    )
    return [
        ChannelDeliveryResponse(
            id=item.id,
            kind=item.kind,
            status=item.status,
            provider_message_id=item.provider_message_id,
            created_at=item.created_at,
            sent_at=item.sent_at,
        )
        for item in deliveries
    ]


@router.post(
    "/{connection_id}/participants/{participant_id}/block",
    response_model=ChannelParticipantResponse,
)
async def block_participant(
    domain: str, connection_id: str, participant_id: str, user: CurrentUser, session: SessionDep
) -> ChannelParticipantResponse:
    _authorize(domain, user)
    await _connection(session, domain, connection_id)
    participant = await session.get(ChannelParticipant, participant_id)
    if participant is None or participant.connection_id != connection_id:
        raise HTTPException(status_code=404, detail="channel participant not found")
    participant.blocked = True
    await session.commit()
    return ChannelParticipantResponse(
        id=participant.id,
        display_name=participant.display_name,
        provider_user_id=participant.provider_user_id,
        provider_chat_id=participant.provider_chat_id,
        blocked=True,
        enrolled_at=participant.enrolled_at,
        last_activity_at=participant.last_activity_at,
    )
