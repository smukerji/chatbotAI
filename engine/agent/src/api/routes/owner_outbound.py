"""Business-initiated WhatsApp messages for a Business Owner's own assistant.

The owner (or their CRM, using the owner's token for now) records customer consent and
sends messages; policy lives in channels/outbound.py.
"""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select

from src.api.deps import SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.api.owner_deps import CurrentBusinessOwner  # noqa: TC001 - FastAPI runtime annotations
from src.channels.outbound import (
    OutboundError,
    TemplateSpec,
    get_state,
    normalize_phone,
    send_outbound,
    set_consent,
    window_closes_at,
    window_open,
)
from src.models.channel import ChannelConnection
from src.models.domain import Domain

router = APIRouter(prefix="/owner/outbound", tags=["owner-outbound"])


class ConsentRequest(BaseModel):
    phone: str = Field(min_length=8, max_length=32)
    name: str = Field(default="", max_length=255)
    opted_in: bool = True
    source: str = Field(default="crm_import", max_length=255)


class TemplateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=512)
    language: str = Field(default="en_US", max_length=16)
    params: list[str] = Field(default_factory=list, max_length=20)


class SendRequest(BaseModel):
    phone: str = Field(min_length=8, max_length=32)
    name: str = Field(default="", max_length=255)
    text: str | None = Field(default=None, max_length=4096)
    template: TemplateRequest | None = None
    context_note: str = Field(default="", max_length=1000)
    """What the template said, in plain words, so the agent understands the reply."""


class ContactStatus(BaseModel):
    phone: str
    name: str
    opted_in: bool
    opt_in_source: str
    opted_out_at: datetime | None
    last_customer_message_at: datetime | None
    window_open: bool
    window_closes_at: datetime | None
    can_send_text: bool
    can_send_template: bool


async def _owner_connection(session: SessionDep, account: CurrentBusinessOwner) -> ChannelConnection:
    if not account.domain_ids:
        raise HTTPException(status_code=404, detail="no assistant yet")
    domain = await session.get(Domain, account.domain_ids[-1])
    if domain is None:
        raise HTTPException(status_code=404, detail="no assistant yet")
    connection = (
        await session.execute(
            select(ChannelConnection).where(
                ChannelConnection.domain == domain.name,
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.status != "disconnected",
            )
        )
    ).scalar_one_or_none()
    if connection is None:
        raise HTTPException(status_code=409, detail="WhatsApp is not connected for this assistant")
    return connection


def _raise(exc: OutboundError) -> None:
    raise HTTPException(status_code=exc.status_code, detail={"code": exc.code, "message": exc.message})


@router.post("/contacts", response_model=ContactStatus, summary="Record a customer's consent (or opt-out)")
async def record_consent(
    body: ConsentRequest, account: CurrentBusinessOwner, session: SessionDep
) -> ContactStatus:
    connection = await _owner_connection(session, account)
    try:
        state = await set_consent(
            session, connection, body.phone, opted_in=body.opted_in, source=body.source, display_name=body.name
        )
    except OutboundError as exc:
        _raise(exc)
    await session.commit()
    return _status(state)


@router.get("/contacts/{phone}", response_model=ContactStatus, summary="Consent and 24-hour window status")
async def contact_status(phone: str, account: CurrentBusinessOwner, session: SessionDep) -> ContactStatus:
    connection = await _owner_connection(session, account)
    try:
        digits = normalize_phone(phone)
    except OutboundError as exc:
        _raise(exc)
    state = await get_state(session, connection.id, digits, create=False)
    if state is None:
        raise HTTPException(status_code=404, detail="unknown customer")
    return _status(state)


@router.post("/messages", summary="Send a business-initiated WhatsApp message")
async def send_message(body: SendRequest, account: CurrentBusinessOwner, session: SessionDep) -> dict:
    connection = await _owner_connection(session, account)
    template = (
        TemplateSpec(name=body.template.name, language=body.template.language, body_params=body.template.params)
        if body.template
        else None
    )
    try:
        return await send_outbound(
            session,
            connection,
            body.phone,
            text=body.text,
            template=template,
            context_note=body.context_note,
            display_name=body.name,
        )
    except OutboundError as exc:
        _raise(exc)
    raise AssertionError("unreachable")


def _status(state) -> ContactStatus:  # noqa: ANN001
    is_open = window_open(state)
    opted_out = state.opted_out_at is not None and not state.opted_in
    return ContactStatus(
        phone=state.phone,
        name=state.display_name,
        opted_in=state.opted_in,
        opt_in_source=state.opt_in_source,
        opted_out_at=state.opted_out_at,
        last_customer_message_at=state.last_customer_message_at,
        window_open=is_open,
        window_closes_at=window_closes_at(state),
        can_send_text=is_open and not opted_out,
        can_send_template=not opted_out and (is_open or state.opted_in),
    )
