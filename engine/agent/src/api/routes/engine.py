"""Engine API — called server-to-server by the Torri app (never by browsers).

The Torri app is the only product users see; this service is its agent engine. Every
call carries ``X-Engine-Key`` (shared secret, ``APP_ENGINE_API_KEY``) and addresses a
Torri chatbot by its own id; one Torri bot = one engine agent (a Domain row whose
``external_bot_id`` is that id). All conversation access is scoped to that bot.
"""

from __future__ import annotations

import hmac
from datetime import datetime
from typing import TYPE_CHECKING, Annotated, Any, Literal
from uuid import NAMESPACE_URL, uuid5

import structlog
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from src.agents.session_tracking import record_chat_message
from src.agents.timeline import build_timeline
from src.api.deps import SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.channels.outbound import OutboundError, get_state, normalize_phone, window_open
from src.channels.registry import get_provider
from src.channels.takeover import HUMAN, hand_back, is_waiting, note, take_over
from src.core.config import get_app_settings, get_channel_settings
from src.core.crypto import decrypt_credential
from src.models.channel import (
    ChannelConnection,
    ChannelConversation,
    ChannelDelivery,
    ChannelParticipant,
)
from src.models.chat_message import ChatMessage
from src.models.domain import Domain
from src.schemas.chat import ChatResponse

if TYPE_CHECKING:
    from src.api.chat.turn_setup import TurnModel
    from src.schemas.chat import ChatRequest

log = structlog.get_logger(__name__)


async def require_engine_key(x_engine_key: Annotated[str | None, Header()] = None) -> None:
    expected = get_app_settings().ENGINE_API_KEY
    if not expected:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "engine API not configured")
    if not x_engine_key or not hmac.compare_digest(expected.encode(), x_engine_key.encode()):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid engine key")


router = APIRouter(
    prefix="/engine", tags=["engine"], dependencies=[Depends(require_engine_key)]
)


# --- bot <-> agent link ------------------------------------------------------------


class LinkRequest(BaseModel):
    domain: str = Field(min_length=1, max_length=255)


@router.put("/bots/{bot_id}/link", summary="Link a Torri chatbot to its engine agent")
async def link_bot(bot_id: str, body: LinkRequest, session: SessionDep) -> dict[str, str]:
    domain = (await session.execute(select(Domain).where(Domain.name == body.domain))).scalar_one_or_none()
    if domain is None:
        raise HTTPException(404, "agent not found")
    other = (
        await session.execute(select(Domain).where(Domain.external_bot_id == bot_id))
    ).scalar_one_or_none()
    if other is not None and other.id != domain.id:
        raise HTTPException(409, "this bot is already linked to a different agent")
    if domain.external_bot_id and domain.external_bot_id != bot_id:
        raise HTTPException(409, "this agent already serves a different bot")
    domain.external_bot_id = bot_id
    await session.commit()
    return {"bot_id": bot_id, "domain": domain.name}


MAX_INSTRUCTIONS = 24_000
"""Owner instructions accepted per bot (longest on dev today: ~9,700 chars). The app
shortens anything longer before sending, keeping the voice-setup section whole."""


class ConciergeRequest(BaseModel):
    business_name: str = Field(min_length=1, max_length=200)
    instructions: str = Field(default="", max_length=MAX_INSTRUCTIONS)
    booking_approval: bool = True
    commerce: bool = False
    timezone: str = Field(default="", max_length=64)
    """IANA timezone of the business (e.g. Asia/Kolkata); used for 'today' and 'tomorrow'."""


def concierge_domain_name(bot_id: str) -> str:
    slug = "".join(ch if ch.isalnum() else "-" for ch in bot_id.lower()).strip("-")
    return f"concierge-{slug}"[:120]


@router.put("/bots/{bot_id}/concierge", summary="Create or update a bot's multi-agent concierge")
async def upsert_concierge(
    bot_id: str, body: ConciergeRequest, session: SessionDep, request: Request
) -> dict[str, Any]:
    """One call makes a Torri bot agentic: a coordinator + specialists acting on the
    bot's own data through its scoped Torri-app connector. Idempotent."""
    from src.connectors.torri_app import connector_name, register_torri_app_connector
    from src.domains.concierge import (
        CONCIERGE_GUARDRAILS,
        COORDINATOR_TOOLS,
        concierge_subagents,
        coordinator_prompt,
    )
    from src.domains.loader import register_db_domain

    settings = get_app_settings()
    if not settings.TORRI_APP_URL:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "TORRI_APP_URL not configured")

    row = (
        await session.execute(select(Domain).where(Domain.external_bot_id == bot_id))
    ).scalar_one_or_none()
    if row is None:
        row = Domain(
            name=concierge_domain_name(bot_id),
            external_bot_id=bot_id,
            created_by_user_id="torri-app",
        )
        session.add(row)
    row.connector = connector_name(row.name)
    row.agent_mode = "multi_agent"
    row.prompt_profile = "generic"
    row.system_prompt = coordinator_prompt(body.business_name, body.instructions)
    row.subagents = concierge_subagents(
        booking_approval=body.booking_approval, commerce=body.commerce
    )
    row.guardrails = dict(CONCIERGE_GUARDRAILS)
    row.inline_tools = []
    # The coordinator searches itself: two model turns fewer per business question.
    row.tools = list(COORDINATOR_TOOLS)
    row.common_agent_enabled = False
    row.behavioral_memory = True
    from src.domains.concierge import valid_timezone

    row.business_answers = {"business_name": body.business_name, "timezone": valid_timezone(body.timezone)}
    await session.commit()
    await session.refresh(row)

    register_torri_app_connector(row.name, bot_id)
    register_db_domain(row)
    runtime = getattr(request.app.state, "agent_runtime", None)
    if runtime is not None:
        runtime.invalidate_domain(row.name)
    return {
        "bot_id": bot_id,
        "domain": row.name,
        "specialists": [s["name"] for s in row.subagents],
        "approval_gated": [t for s in row.subagents for t in s.get("interrupt_on", [])],
    }


async def _bot_domain(session: SessionDep, bot_id: str) -> Domain:
    domain = (
        await session.execute(select(Domain).where(Domain.external_bot_id == bot_id))
    ).scalar_one_or_none()
    if domain is None:
        raise HTTPException(404, "bot not linked")
    return domain


# --- WhatsApp Embedded Signup (customer connects their own number) ----------------------


class EmbeddedSignupRequest(BaseModel):
    code: str = Field(min_length=1, max_length=2048)
    # Usually sent by Meta's popup; when missing, the engine finds them from the token.
    waba_id: str = Field(default="", max_length=32)
    phone_number_id: str = Field(default="", max_length=32)
    business_id: str = Field(default="", max_length=32)
    # The page that opened Meta's popup; Meta may have tied the code to it as redirect_uri.
    page_url: str = Field(default="", max_length=2048)
    # The exact redirect_uri of the OAuth dialog the app opened (Torri's callback page).
    redirect_uri: str = Field(default="", max_length=2048)


async def _bot_whatsapp(session: SessionDep, domain: str) -> ChannelConnection | None:
    return (
        await session.execute(
            select(ChannelConnection)
            .where(
                ChannelConnection.domain == domain,
                ChannelConnection.provider == "whatsapp",
                ChannelConnection.status != "disconnected",
            )
            .order_by(ChannelConnection.updated_at.desc())
        )
    ).scalars().first()


@router.get("/bots/{bot_id}/whatsapp", summary="This bot's WhatsApp connection (no secrets)")
async def get_bot_whatsapp(bot_id: str, session: SessionDep) -> dict[str, Any]:
    from src.channels.whatsapp.embedded_signup import describe

    domain = await _bot_domain(session, bot_id)
    return describe(await _bot_whatsapp(session, domain.name))


@router.post(
    "/bots/{bot_id}/whatsapp/embedded-signup",
    summary="Finish Meta Embedded Signup: connect the customer's own WhatsApp number",
)
async def bot_whatsapp_embedded_signup(
    bot_id: str, body: EmbeddedSignupRequest, session: SessionDep
) -> dict[str, Any]:
    from src.channels.whatsapp.embedded_signup import EmbeddedSignupError, complete_signup, describe

    domain = await _bot_domain(session, bot_id)
    try:
        connection = await complete_signup(
            session,
            domain=domain.name,
            code=body.code,
            waba_id=body.waba_id,
            phone_number_id=body.phone_number_id,
            business_id=body.business_id,
            page_url=body.page_url,
            redirect_uri=body.redirect_uri,
        )
    except EmbeddedSignupError as exc:
        await session.rollback()
        raise HTTPException(exc.status_code, {"step": exc.step, "message": exc.message}) from exc
    await session.commit()
    await session.refresh(connection)
    return describe(connection)


@router.delete("/bots/{bot_id}/whatsapp", summary="Disconnect this bot's WhatsApp number")
async def delete_bot_whatsapp(bot_id: str, session: SessionDep) -> dict[str, Any]:
    from src.channels.whatsapp.embedded_signup import disconnect

    domain = await _bot_domain(session, bot_id)
    removed = await disconnect(session, domain=domain.name)
    await session.commit()
    return {"disconnected": removed}


async def _bot_conversation(
    session: SessionDep, bot_id: str, conversation_id: str
) -> tuple[ChannelConversation, ChannelConnection, ChannelParticipant]:
    """Load a conversation only if it belongs to this bot (tenant scoping)."""
    domain = await _bot_domain(session, bot_id)
    row = (
        await session.execute(
            select(ChannelConversation, ChannelConnection, ChannelParticipant)
            .join(ChannelConnection, ChannelConnection.id == ChannelConversation.connection_id)
            .join(ChannelParticipant, ChannelParticipant.id == ChannelConversation.participant_id)
            .where(
                ChannelConversation.id == conversation_id,
                ChannelConnection.domain == domain.name,
            )
        )
    ).first()
    if row is None:
        raise HTTPException(404, "conversation not found")
    return row[0], row[1], row[2]


# --- inbox -----------------------------------------------------------------------------


def _summary(
    conversation: ChannelConversation,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    last_text: str,
) -> dict[str, Any]:
    return {
        "id": conversation.id,
        "channel": connection.provider,
        "customer": {
            "name": participant.display_name,
            "handle": participant.provider_user_id,
        },
        "handled_by": conversation.handled_by,
        "taken_over_by": conversation.taken_over_by,
        "waiting": is_waiting(conversation, get_channel_settings().UNANSWERED_AFTER_SECONDS),
        "last_customer_message_at": conversation.last_customer_message_at,
        "last_reply_at": max(
            [t for t in (conversation.last_agent_reply_at, conversation.last_staff_activity_at) if t],
            default=None,
        ),
        "last_message": last_text[:200],
        "updated_at": conversation.updated_at,
    }


@router.get("/bots/{bot_id}/conversations", summary="Inbox: this bot's conversations")
async def list_conversations(
    bot_id: str,
    session: SessionDep,
    filter: Annotated[str, Query(pattern="^(all|waiting|human)$")] = "all",
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> list[dict[str, Any]]:
    domain = await _bot_domain(session, bot_id)
    rows = (
        await session.execute(
            select(ChannelConversation, ChannelConnection, ChannelParticipant)
            .join(ChannelConnection, ChannelConnection.id == ChannelConversation.connection_id)
            .join(ChannelParticipant, ChannelParticipant.id == ChannelConversation.participant_id)
            .where(ChannelConnection.domain == domain.name)
            .order_by(ChannelConversation.updated_at.desc())
            .limit(500)
        )
    ).all()
    out = []
    for conversation, connection, participant in rows:
        if filter == "human" and conversation.handled_by != HUMAN:
            continue
        if filter == "waiting" and not is_waiting(
            conversation, get_channel_settings().UNANSWERED_AFTER_SECONDS
        ):
            continue
        last = (
            await session.execute(
                select(ChatMessage.text)
                .where(ChatMessage.session_id == conversation.session_id)
                .order_by(ChatMessage.created_at.desc())
                .limit(1)
            )
        ).scalar()
        out.append(_summary(conversation, connection, participant, _display_text(last or "")))
        if len(out) >= limit:
            break
    return out


@router.get(
    "/bots/{bot_id}/conversations/{conversation_id}/messages", summary="Full transcript"
)
async def conversation_messages(
    bot_id: str, conversation_id: str, session: SessionDep
) -> dict[str, Any]:
    conversation, connection, participant = await _bot_conversation(session, bot_id, conversation_id)
    messages = (
        await session.execute(
            select(ChatMessage)
            .where(ChatMessage.session_id == conversation.session_id)
            .order_by(ChatMessage.created_at.asc())
        )
    ).scalars()
    return {
        "conversation": _summary(conversation, connection, participant, ""),
        "messages": [
            {
                "id": m.id,
                "role": m.role,  # user | agent | staff
                "text": _display_text(m.text) if m.role == "user" else m.text,
                "at": m.created_at,
                **(
                    {"timeline": build_timeline(m.thinking_steps, m.tool_calls)}
                    if m.role == "agent"
                    else {}
                ),
            }
            for m in messages
        ],
    }


@router.get("/bots/{bot_id}/activity", summary="Live agent activity across every channel")
async def bot_activity(
    bot_id: str,
    session: SessionDep,
    since: Annotated[datetime | None, Query(description="Only replies after this time (UTC)")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
) -> dict[str, Any]:
    """Newest agent replies for this bot — web chat and every channel — each with
    its step timeline. Poll with `since` = the newest `at` already shown."""
    from src.models.chat_session import ChatSession

    domain = await _bot_domain(session, bot_id)
    query = (
        select(ChatMessage, ChatSession.id)
        .join(ChatSession, ChatSession.id == ChatMessage.session_id)
        .where(ChatSession.domain == domain.name, ChatMessage.role == "agent")
    )
    if since is not None:
        query = query.where(ChatMessage.created_at > since.replace(tzinfo=None))
    rows = (await session.execute(query.order_by(ChatMessage.created_at.desc()).limit(limit))).all()
    session_ids = {sid for _, sid in rows}
    channels: dict[str, tuple[str, str]] = {}
    if session_ids:
        for sid, provider, conv_id in (
            await session.execute(
                select(ChannelConversation.session_id, ChannelConnection.provider, ChannelConversation.id)
                .join(ChannelConnection, ChannelConnection.id == ChannelConversation.connection_id)
                .where(ChannelConversation.session_id.in_(session_ids))
            )
        ).all():
            channels[sid] = (provider, conv_id)
    asked: dict[str, str | None] = {}
    kinds: dict[str, str] = {}
    for m, _ in rows:  # what each reply answered: a customer message, or an approval decision
        prev = (
            await session.execute(
                select(ChatMessage.role, ChatMessage.text)
                .where(ChatMessage.session_id == m.session_id, ChatMessage.created_at < m.created_at)
                .order_by(ChatMessage.created_at.desc())
                .limit(1)
            )
        ).first()
        text = prev[1] if prev is not None and prev[0] == "user" else None
        if text and text.startswith(_RESUME_PREFIX):
            kinds[m.id] = f"approval {text[len(_RESUME_PREFIX):].rstrip(']').strip()}"
            asked[m.id] = None
        else:
            kinds[m.id] = "message"
            asked[m.id] = _display_text(text) if text else None
    return {
        "items": [
            {
                "message_id": m.id,
                "session_id": sid,
                "channel": channels.get(sid, ("web", ""))[0],
                "conversation_id": channels.get(sid, ("", ""))[1] or None,
                "customer_message": asked[m.id],
                "kind": kinds[m.id],  # "message" | "approval approve" | "approval reject"
                "reply": m.text,
                "at": m.created_at,
                "timeline": build_timeline(m.thinking_steps, m.tool_calls),
            }
            for m, sid in rows
        ]
    }


# --- conversation turns relayed by the Torri app ------------------------------------


class AppTurnDecision(BaseModel):
    type: Literal["approve", "reject"]
    message: str | None = Field(default=None, max_length=1000)


class AppTurnRequest(BaseModel):
    thread_id: str = Field(min_length=1, max_length=255)
    """The app's own conversation id (web widget, dashboard, QR WhatsApp, Slack…)."""
    message: str | None = Field(default=None, min_length=1, max_length=4000)
    decision: AppTurnDecision | None = None
    """Owner's answer to this thread's pending approval (instead of `message`)."""
    channel: str = Field(default="web", max_length=32)
    verified_phone: str = Field(default="", max_length=32)
    """Phone the app's channel vouches for (its WhatsApp sender) — never typed text."""
    visitor_id: str = Field(default="", max_length=64, pattern=r"^[A-Za-z0-9-]*$")
    """Website widget only: a random id the widget keeps in the visitor's browser. Links
    that browser's chats for continuity; never proof of who is writing."""
    model: str | None = Field(
        default=None,
        max_length=128,
        pattern=r"^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$",
    )
    """The bot's model as a Vercel AI Gateway name ("anthropic/claude-sonnet-5.6"), sent
    with every turn so the owner's Settings apply on the next message. Without it the
    turn runs on the published snapshot's model. The app checks the name on save; an
    unknown one falls back to openai/gpt-4o when it fails."""
    temperature: float | None = Field(default=None, ge=0, le=2)
    """Only with `model`, and only when that model accepts a temperature."""


def app_session_id(bot_id: str, thread_id: str) -> str:
    """Stable engine session for one app conversation, scoped to its bot."""
    return str(uuid5(NAMESPACE_URL, f"torri-app:{bot_id}:{thread_id}"))


def _gateway_key_set() -> bool:
    """Whether a Vercel AI Gateway key is configured (api_key_for("vercel") without its
    per-call logging)."""
    import os

    from src.core.config import get_llm_settings

    settings = get_llm_settings()
    return bool(
        settings.VERCEL_API_KEY
        or os.environ.get("AI_GATEWAY_API_KEY")
        or (settings.API_KEY and (settings.PROVIDER or "").lower() == "vercel")
    )


def _turn_model(bot_id: str, domain: Domain, body: AppTurnRequest) -> TurnModel | None:
    """The model this turn runs on instead of the snapshot's: the one the app sent,
    but only for the agent the app set up itself (PUT /concierge, served through the
    bot's torri-app connector). An agent the engine manages itself (linked with PUT
    /link) keeps its own published model."""
    from src.api.chat.turn_setup import TurnModel
    from src.connectors.torri_app import connector_name

    if not body.model or domain.connector != connector_name(domain.name):
        return None
    if not _gateway_key_set():
        # Without the key every gateway call fails, the fallback included.
        log.warning("app_turn_model_ignored", bot_id=bot_id, model=body.model, reason="no AI_GATEWAY_API_KEY")
        return None
    log.info("app_turn_model", bot_id=bot_id, domain=domain.name, model=body.model)
    return TurnModel(model=body.model, temperature=body.temperature)


async def _prepare_app_turn(
    bot_id: str, body: AppTurnRequest, session: SessionDep, *, stream: bool
) -> tuple[ChatRequest, TurnModel | None]:
    """Everything before an app turn runs, shared by /chat and /chat/stream so both
    give the same status codes (422 for a bad body, 404 "bot not linked") and both
    set the turn identity and remember the customer."""
    from src.connectors.torri_app import set_app_turn_identity
    from src.schemas.chat import ChatRequest, ResumeDecision

    if (body.message is None) == (body.decision is None):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "send exactly one of message or decision")
    domain = await _bot_domain(session, bot_id)
    visitor_id = body.visitor_id if (body.channel or "web").lower() == "web" else ""
    set_app_turn_identity(
        thread_id=body.thread_id,
        channel=body.channel,
        verified_phone=body.verified_phone,
        visitor_id=visitor_id,
        customer_message=body.message or "",
    )
    if body.message is not None:
        from src.services.customer_capture import capture_app_turn

        await capture_app_turn(
            domain_id=domain.id,
            channel=body.channel,
            thread_id=body.thread_id,
            verified_phone=body.verified_phone,
            session_id=app_session_id(bot_id, body.thread_id),
            visitor_id=visitor_id,
        )
    chat_request = ChatRequest(
        message=body.message,
        session_id=app_session_id(bot_id, body.thread_id),
        domain=domain.name,
        channel=body.channel,
        resume=[ResumeDecision(type=body.decision.type, message=body.decision.message)]
        if body.decision
        else None,
        supersede_pending_approval=body.message is not None,
        stream=stream,
    )
    return chat_request, _turn_model(bot_id, domain, body)


async def _run_app_turn(
    bot_id: str,
    chat_request: ChatRequest,
    session: SessionDep,
    request: Request,
    turn_model: TurnModel | None = None,
) -> ChatResponse | StreamingResponse:
    """Run a prepared app turn as the bot's public guest. Raises
    ChatTurnAwaitingApproval while the thread still waits on the owner."""
    from src.api.chat.service import run_domain_chat
    from src.api.public_agents.guest import PublicDomainUser

    return await run_domain_chat(
        chat_request,
        actor=PublicDomainUser(f"torri-app:{bot_id}", chat_request.domain),
        session=session,
        runtime=request.app.state.agent_runtime,
        turn_model=turn_model,
    )


@router.post("/bots/{bot_id}/chat", summary="Run one agent turn for a Torri app conversation")
async def app_turn(
    bot_id: str, body: AppTurnRequest, session: SessionDep, request: Request
) -> dict[str, Any]:
    """The Torri app's channels (web widget, dashboard test chat, QR WhatsApp,
    Telegram, Slack) send their turns here, so every channel runs the same
    engine agent. A new message replaces a still-pending approval on the thread,
    as in the app. 404 = this bot is not on the engine."""
    from src.api.chat.exceptions import ChatTurnAwaitingApproval

    chat_request, turn_model = await _prepare_app_turn(bot_id, body, session, stream=False)
    try:
        response = await _run_app_turn(bot_id, chat_request, session, request, turn_model)
    except ChatTurnAwaitingApproval as exc:
        return {"reply": "", "pending_actions": exc.action_requests, "timeline": []}
    if not isinstance(response, ChatResponse):  # never streamed here
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "unexpected streamed turn")
    pending = response.pending_actions or []
    return {
        "reply": "" if pending else response.reply,
        "pending_actions": pending,
        "timeline": response.timeline or [],
        "session_id": response.session_id,
    }


@router.post(
    "/bots/{bot_id}/chat/stream",
    summary="Run one agent turn for a Torri app conversation, streaming the reply",
    response_class=StreamingResponse,
)
async def app_turn_stream(
    bot_id: str, body: AppTurnRequest, session: SessionDep, request: Request
) -> StreamingResponse:
    """Same auth, body and pre-stream status codes as /chat. Once the 200 starts,
    the reply arrives as ``data: <json>`` events (see src/api/chat/app_stream.py):
    ``delta`` (user-facing text only, in order), then ``done`` with the same
    reply / pending_actions / timeline / session_id fields as /chat, or ``error``
    if the turn fails. ``done.reply`` always equals every delta joined."""
    from src.api.chat.app_stream import app_stream_events, awaiting_approval_events
    from src.api.chat.exceptions import ChatTurnAwaitingApproval
    from src.api.chat.service import latest_timeline

    chat_request, turn_model = await _prepare_app_turn(bot_id, body, session, stream=True)
    session_id = chat_request.session_id or ""
    headers = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    try:
        response = await _run_app_turn(bot_id, chat_request, session, request, turn_model)
    except ChatTurnAwaitingApproval as exc:
        return StreamingResponse(
            awaiting_approval_events(exc.action_requests, session_id=session_id),
            media_type="text/event-stream",
            headers=headers,
        )
    if not isinstance(response, StreamingResponse):  # always streamed here
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "unexpected unstreamed turn")

    async def load_timeline() -> list[dict[str, Any]]:
        return await latest_timeline(session, session_id)

    return StreamingResponse(
        app_stream_events(response.body_iterator, session_id=session_id, load_timeline=load_timeline),
        media_type="text/event-stream",
        headers=headers,
    )


# turn_setup.py stores an approval resume as this pseudo user message.
_RESUME_PREFIX = "[Resumed session with decision:"


def _display_text(text: str) -> str:
    """Hide the engine's internal context lines (channel marker, handover note,
    business-sent context) from the customer message shown in the inbox."""
    marker = "[Customer's new message]\n"
    if marker in text:
        text = text.rsplit(marker, 1)[1]
    marker = "[Customer's reply]\n"
    if marker in text:
        text = text.rsplit(marker, 1)[1]
    if text.startswith("[channel: "):
        text = text.split("\n", 1)[1] if "\n" in text else ""
    return text


# --- takeover ----------------------------------------------------------------------------


class StaffRequest(BaseModel):
    staff_name: str = Field(default="Staff", min_length=1, max_length=255)


class StaffReplyRequest(StaffRequest):
    text: str = Field(min_length=1, max_length=4096)


@router.post("/bots/{bot_id}/conversations/{conversation_id}/takeover", summary="Staff takes over")
async def takeover(
    bot_id: str, conversation_id: str, body: StaffRequest, session: SessionDep
) -> dict[str, Any]:
    conversation, connection, participant = await _bot_conversation(session, bot_id, conversation_id)
    take_over(conversation, body.staff_name)
    await session.commit()
    return _summary(conversation, connection, participant, "")


@router.post("/bots/{bot_id}/conversations/{conversation_id}/handback", summary="Return to agent")
async def handback(bot_id: str, conversation_id: str, session: SessionDep) -> dict[str, Any]:
    conversation, connection, participant = await _bot_conversation(session, bot_id, conversation_id)
    hand_back(conversation)
    await session.commit()
    return _summary(conversation, connection, participant, "")


@router.post(
    "/bots/{bot_id}/conversations/{conversation_id}/reply",
    summary="Staff replies to the customer (takes the chat over if needed)",
)
async def staff_reply(
    bot_id: str, conversation_id: str, body: StaffReplyRequest, session: SessionDep
) -> dict[str, Any]:
    conversation, connection, participant = await _bot_conversation(session, bot_id, conversation_id)
    if connection.provider == "whatsapp":
        # Meta only allows free text inside 24h of the customer's last message.
        try:
            state = await get_state(
                session, connection.id, normalize_phone(participant.provider_user_id), create=False
            )
        except OutboundError:
            state = None
        if state is None or not window_open(state):
            raise HTTPException(
                409,
                {
                    "code": "outside_window",
                    "message": "More than 24 hours since the customer last wrote; "
                    "send an approved template instead.",
                },
            )
    take_over(conversation, body.staff_name)
    delivery = ChannelDelivery(
        connection_id=connection.id, participant_id=participant.id, kind="staff_reply"
    )
    session.add(delivery)
    provider = get_provider(connection.provider)
    try:
        message_id = await provider.send_message(
            decrypt_credential(connection.credential_encrypted), participant.provider_chat_id, body.text
        )
    except Exception as exc:
        delivery.status, delivery.last_error = "failed", str(exc)[:500]
        await session.commit()
        raise HTTPException(502, {"code": "provider_error", "message": str(exc)[:300]}) from exc
    now = datetime.utcnow()
    delivery.status, delivery.sent_at = "sent", now
    delivery.provider_message_id = str(message_id or "")
    delivery.message_text = body.text
    await record_chat_message(session, session_id=conversation.session_id, role="staff", text=body.text)
    note(conversation, f"Staff ({body.staff_name})", body.text, now)
    await session.commit()
    return {"status": "sent", "conversation": _summary(conversation, connection, participant, body.text)}


@router.post("/maintenance/summaries", summary="Summarise quiet conversations")
async def summarize_quiet_conversations(
    idle_minutes: int = Query(default=30, ge=0, le=7 * 24 * 60),
    limit: int = Query(default=20, ge=1, le=100),
) -> dict[str, Any]:
    """Write summaries and open items for conversations that have gone quiet. Safe to call
    on a schedule (e.g. every 15 minutes); a turn also triggers a small sweep by itself."""
    from src.services.conversation_summary import sweep

    return {"summarized": await sweep(idle_minutes=idle_minutes, limit=limit)}
