"""Consume queued provider events without exposing agent internals to users."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import structlog
from sqlalchemy import select
from starlette.responses import StreamingResponse

from src.api.chat.exceptions import ChatTurnAwaitingApproval
from src.api.chat.service import pause_chat_turn, run_domain_chat
from src.channels.conversation_hooks import (
    conversation_handled_by_human,
    note_customer_during_takeover,
    prepare_inbound,
    record_agent_reply,
)
from src.channels.live_response import LiveResponsePresenter, _parse_frames
from src.channels.providers import InboundCallback, InboundText, InboundUnsupportedContent
from src.channels.whatsapp.cloud_media import enrich_media_payload, media_kind
from src.channels.registry import get_provider
from src.core.config import get_channel_settings
from src.core.crypto import decrypt_credential
from src.core.security import verify_public_secret
from src.models.channel import (
    ChannelApproval,
    ChannelConnection,
    ChannelConversation,
    ChannelDelivery,
    ChannelInboundEvent,
    ChannelInvite,
    ChannelParticipant,
)
from src.models.chat_session import ChatSession
from src.models.domain_config import DomainDeployment, DomainDeploymentRevision
from src.schemas.chat import ChatRequest, ResumeDecision
from src.services.customer_capture import capture_channel_message

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.agents.runtime import AgentRuntime

log = structlog.get_logger(__name__)


class ChannelActor:
    """A scoped identity accepted only for its assigned published domain."""

    def __init__(
        self, *, provider: str, connection_id: str, participant_id: str, domain: str
    ) -> None:
        self.id = f"{provider}:{connection_id}:{participant_id}"
        self._domain = domain

    def can_administer(self, domain: str) -> bool:
        return domain == self._domain


def _provider_name(connection: ChannelConnection) -> str:
    """Keep persisted channel identity explicit while tolerating legacy test fixtures."""
    return str(getattr(connection, "provider", "telegram"))


async def process_inbound_event(
    session: AsyncSession, event: ChannelInboundEvent, runtime: AgentRuntime
) -> None:
    connection = await session.get(ChannelConnection, event.connection_id)
    if connection is None or not connection.enabled:
        return
    token = decrypt_credential(connection.credential_encrypted)
    provider = get_provider(connection.provider)
    if connection.provider == "whatsapp" and media_kind(event.payload):
        # Voice notes and photos become text (transcript / description) before
        # parsing; on failure the original payload falls through to the polite
        # "please send text" reply.
        enriched = await enrich_media_payload(event.payload, token)
        if enriched is not None:
            event.payload = enriched
    inbound = provider.parse_update(event.payload, credential=token)
    if inbound is None:
        return
    inbound = await _resolve_whatsapp_identity(provider, token, inbound)
    connection.last_inbound_at = datetime.utcnow()
    if isinstance(inbound, InboundCallback):
        await _handle_callback(session, connection, inbound, runtime)
        return
    if isinstance(inbound, InboundUnsupportedContent):
        await _handle_unsupported_content(session, connection, inbound)
        return
    await _handle_text(session, connection, inbound, runtime)


async def _handle_text(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundText,
    runtime: AgentRuntime,
) -> None:
    token = decrypt_credential(connection.credential_encrypted)
    provider = get_provider(connection.provider)
    command, _, argument = inbound.text.partition(" ")
    participant = await _participant(session, connection, inbound)
    if command.lower() == "/start":
        if _requires_invite(connection):
            await _start(session, connection, inbound, argument.strip(), participant)
        else:
            participant = await _enrol_open_participant(session, connection, inbound, participant)
        return
    if participant is None or participant.blocked:
        if not _requires_invite(connection):
            participant = await _enrol_open_participant(session, connection, inbound, participant)
        elif participant is None and _looks_like_invite_code(inbound.text):
            await _start(session, connection, inbound, inbound.text, None)
            return
        else:
            await provider.send_message(
                token,
                inbound.chat_id,
                "This assistant is private. Open its invitation link, or paste your invitation code "
                "to connect.",
            )
            return
    if participant is None or participant.blocked:
        return
    participant.last_activity_at = datetime.utcnow()
    if command.lower() == "/help":
        await provider.send_message(
            token,
            inbound.chat_id,
            "Send a message to begin. /new starts over, /status shows progress, and /stop "
            "cancels the current conversation.",
        )
        return
    conversation = await _conversation(session, connection, participant)
    pending = await _pending_approval(session, connection, participant, conversation.session_id)
    if command.lower() == "/new":
        if pending:
            await _pending_approval_reminder(provider, token, inbound.chat_id, connection.provider)
            return
        await _restart_conversation(session, connection, participant, conversation)
        await provider.send_message(token, inbound.chat_id, "Started a new conversation.")
        return
    if command.lower() == "/status":
        await provider.send_message(
            token,
            inbound.chat_id,
            "Your assistant is ready. Any pending change will be shown with approval buttons.",
        )
        return
    if command.lower() == "/stop":
        if pending:
            await _cancel_pending_approval(
                session,
                conversation,
                pending,
                provider,
                token,
                inbound.chat_id,
            )
            await _restart_conversation(session, connection, participant, conversation)
            await session.commit()
            return
        await pause_chat_turn(
            conversation.session_id,
            actor=ChannelActor(
                provider=connection.provider,
                connection_id=connection.id,
                participant_id=participant.id,
                domain=connection.domain,
            ),
            runtime=runtime,
            session=session,
        )
        # A channel has no useful "resume draft" affordance. More importantly,
        # a stopped LangGraph HITL checkpoint must not keep this participant
        # trapped in a review they can no longer see. Preserve the old audit
        # thread, but map the participant to a fresh thread for the next message.
        await _restart_conversation(session, connection, participant, conversation)
        await session.commit()
        await provider.send_message(
            token,
            inbound.chat_id,
            "I cancelled and cleared that conversation. Send a new message when you are ready.",
        )
        return
    if pending:
        if inbound.text.strip().lower() in {"approve", "reject"}:
            await provider.send_message(
                token,
                inbound.chat_id,
                "Please use the review control already shown above. If it is no longer available, "
                "send /stop to cancel the pending change.",
            )
        else:
            await _pending_approval_reminder(provider, token, inbound.chat_id, connection.provider)
        return
    conversation.last_customer_message_at = datetime.utcnow()
    # Remember who this is (one customer across channels); never blocks the reply.
    await capture_channel_message(connection, participant, conversation.session_id)
    # A person on the business side has this chat: the agent stays silent, but the
    # customer's message is still saved and queued in the handover note.
    if await conversation_handled_by_human(session, connection=connection, participant=participant):
        await note_customer_during_takeover(
            session, connection=connection, participant=participant, text=inbound.text
        )
        await session.commit()
        return
    await provider.send_typing(token, inbound.chat_id)
    # First turn of a thread carries the channel/identity marker; later ones do
    # not, because the agent was told to remember it and repeating it every
    # turn would cost tokens for the life of the conversation.
    agent_message = await prepare_inbound(
        session,
        connection=connection,
        participant=participant,
        text=inbound.text,
        is_first_message=await _is_first_turn(session, conversation.session_id),
    )
    if agent_message is None:  # a keyword (STOP/START) already answered by the hooks
        await session.commit()
        return
    # A person on the business side who has taken the chat over must not have
    # the agent answer underneath them.
    if await conversation_handled_by_human(session, connection=connection, participant=participant):
        await session.commit()
        return
    await _run_turn(
        session,
        connection,
        participant,
        conversation,
        ChatRequest(
            message=agent_message,
            session_id=conversation.session_id,
            domain=connection.domain,
            stream=True,
        ),
        runtime,
        inbound.chat_id,
    )


async def _handle_callback(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundCallback,
    runtime: AgentRuntime,
) -> None:
    token = decrypt_credential(connection.credential_encrypted)
    provider = get_provider(connection.provider)
    participant = await _participant(session, connection, inbound)
    if participant is None or participant.blocked:
        return
    approval_id, decision = await _approval_action(session, connection, participant, inbound.data)
    if approval_id is None or decision is None:
        if connection.provider == "whatsapp" and inbound.data.startswith("wa-ordinal:"):
            # "1" and "2" are only special while this participant has a
            # pending approval. Outside that state, preserve the user's text
            # as a normal message instead of silently dropping it.
            await _handle_text(
                session,
                connection,
                InboundText(
                    event_id=inbound.event_id,
                    user_id=inbound.user_id,
                    chat_id=inbound.chat_id,
                    text=inbound.data.split(":", 2)[-1],
                    display_name=inbound.display_name,
                ),
                runtime,
            )
        return
    approval = (
        await session.execute(
            select(ChannelApproval).where(ChannelApproval.id == approval_id).with_for_update()
        )
    ).scalar_one_or_none()
    if (
        approval is None
        or approval.connection_id != connection.id
        or approval.participant_id != participant.id
    ):
        return
    if approval.status == "processing":
        await provider.send_message(
            token, inbound.chat_id, "That review is already being processed."
        )
        return
    if approval.status != "pending" or approval.expires_at < datetime.utcnow():
        if approval.status == "pending":
            approval.status = "expired"
            approval.resolved_at = datetime.utcnow()
            await session.commit()
        await provider.send_message(
            token, inbound.chat_id, "That approval has expired. Send the request again when ready."
        )
        return
    conversation = await _conversation_for_session(session, approval.session_id)
    deployment = await session.get(DomainDeployment, connection.domain)
    if deployment is None:
        approval.status = "expired"
        await session.commit()
        await provider.send_message(
            token, inbound.chat_id, "That approval is no longer available. Send the request again."
        )
        return
    if conversation.active_revision != approval.live_revision:
        approval.status = "expired"
        approval.resolved_at = datetime.utcnow()
        await session.commit()
        await provider.edit_message(
            token,
            inbound.chat_id,
            approval.provider_message_id,
            "This review is no longer valid. Send the request again to create a new review.",
            buttons=[],
        )
        return
    approval.status = "processing"
    await session.commit()
    decisions = [ResumeDecision(type=decision) for _ in approval.action_requests]
    try:
        outcome = await _run_turn(
            session,
            connection,
            participant,
            conversation,
            ChatRequest(
                session_id=approval.session_id,
                domain=connection.domain,
                stream=True,
                resume=decisions,
            ),
            runtime,
            inbound.chat_id,
        )
    except Exception as exc:
        approval.status = "failed"
        approval.resolved_at = datetime.utcnow()
        await session.commit()
        try:
            await provider.edit_message(
                token,
                inbound.chat_id,
                approval.provider_message_id,
                "I couldn't complete that review. No external change was confirmed. Send the request again when ready.",
                buttons=[],
            )
        except RuntimeError as delivery_error:
            if getattr(delivery_error, "is_transient", False):
                raise
        if getattr(exc, "is_transient", False):
            raise
        return
    if outcome == "awaiting_approval":
        # The prior decision was accepted by the graph, but the resumed turn
        # reached another gated action. Keep that history non-terminal and let
        # the newly rendered approval own the next user decision.
        approval.status = "continued"
        approval.resolved_at = datetime.utcnow()
        await session.commit()
        await provider.edit_message(
            token,
            inbound.chat_id,
            approval.provider_message_id,
            "Decision recorded. Review the next action below to continue.",
            buttons=[],
        )
        return
    if outcome != "completed":
        approval.status = "failed"
        approval.resolved_at = datetime.utcnow()
        await session.commit()
        await provider.edit_message(
            token,
            inbound.chat_id,
            approval.provider_message_id,
            "I couldn't complete that review. No external change was confirmed. Send the request again when ready.",
            buttons=[],
        )
        return
    approval.status = "approved" if decision == "approve" else "rejected"
    approval.resolved_at = datetime.utcnow()
    await session.commit()
    decision_label = "Approved" if decision == "approve" else "Rejected"
    await provider.edit_message(
        token,
        inbound.chat_id,
        approval.provider_message_id,
        f"{decision_label}. The result is shown below.",
        buttons=[],
    )


async def _handle_unsupported_content(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundUnsupportedContent,
) -> None:
    """Keep text-only channels clear without forwarding an attachment to the agent."""
    provider = get_provider(connection.provider)
    participant = await _participant(session, connection, inbound)
    if participant is None or participant.blocked:
        message = (
            "This assistant supports text messages only. Send a text message to get started."
            if connection.provider == "whatsapp"
            else "This private assistant supports text messages only. Start with your invitation link "
            "or invitation code, then send your request as text."
        )
    else:
        message = (
            "Sorry, I couldn't open that "
            f"{'voice note' if inbound.content_kind in {'audio', 'voice'} else inbound.content_kind}. "
            "I can read text, voice notes and photos. Please try again or type your question."
        )
    await provider.send_message(
        decrypt_credential(connection.credential_encrypted), inbound.chat_id, message
    )


async def _run_turn(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    conversation: ChannelConversation,
    request: ChatRequest,
    runtime: AgentRuntime,
    chat_id: str,
) -> str:
    provider = get_provider(connection.provider)
    token = decrypt_credential(connection.credential_encrypted)
    revision, snapshot = await _pinned_revision(
        session, connection.domain, conversation.active_revision
    )
    conversation.active_revision = revision
    try:
        response = await run_domain_chat(
            request,
            actor=ChannelActor(
                provider=connection.provider,
                connection_id=connection.id,
                participant_id=participant.id,
                domain=connection.domain,
            ),
            session=session,
            runtime=runtime,
            snapshot_override=snapshot,
            revision_override=revision,
        )
    except ChatTurnAwaitingApproval as exc:
        if not exc.action_requests:
            await _pending_approval_reminder(provider, token, chat_id, connection.provider)
            return "awaiting_approval"
        # A worker may restart after LangGraph has persisted an interrupt but
        # before Telegram receives its button message. Rehydrate that interrupt
        # as one native approval rather than leaving the participant stuck.
        presenter = LiveResponsePresenter(provider, token, chat_id)
        await presenter.start()
        await _send_approval(
            session,
            connection,
            participant,
            conversation.session_id,
            conversation.active_revision,
            presenter,
            exc.action_requests,
        )
        return "awaiting_approval"
    if not isinstance(response, StreamingResponse):
        await provider.send_message(token, chat_id, response.reply)
        await record_agent_reply(
            session, connection=connection, participant=participant, text=response.reply
        )
        # A completed turn must not hold a revision pin. A later user message
        # starts a new turn and therefore resolves the then-current live revision.
        conversation.active_revision = 0
        await session.commit()
        return "completed"
    presenter = LiveResponsePresenter(provider, token, chat_id)
    await presenter.start()
    progress_delivery = ChannelDelivery(
        connection_id=connection.id,
        participant_id=participant.id,
        kind="progress",
        message_text="Working on your request…",
        provider_message_id=presenter.progress_message_id,
        status="sent",
        sent_at=datetime.utcnow(),
    )
    reply_delivery = ChannelDelivery(
        connection_id=connection.id,
        participant_id=participant.id,
        kind="reply",
        message_text="Preparing your answer…",
        provider_message_id=presenter.reply_message_id,
        status="sent",
        sent_at=datetime.utcnow(),
    )
    deliveries = [reply_delivery]
    if presenter.progress_message_id:
        deliveries.insert(0, progress_delivery)
    session.add_all(deliveries)
    streamed = await presenter.consume(response)
    if streamed.paused:
        await presenter.cancel()
        if presenter.progress_message_id:
            progress_delivery.status = "cancelled"
            progress_delivery.message_text = "Cancelled · you can send a new message."
        reply_delivery.status = "cancelled"
        reply_delivery.message_text = streamed.reply
        conversation.active_revision = 0
    elif streamed.interrupt:
        approval_message_id = await _send_approval(
            session,
            connection,
            participant,
            conversation.session_id,
            conversation.active_revision,
            presenter,
            streamed.interrupt,
        )
        if presenter.progress_message_id:
            progress_delivery.message_text = "Approval required · review the change below"
        reply_delivery.kind = "approval"
        reply_delivery.provider_message_id = approval_message_id
        reply_delivery.message_text = "Approval required"
        await session.commit()
        return "awaiting_approval"
    else:
        final_reply = (
            streamed.reply
            or streamed.error
            or "I couldn't finish that request. Please send it again when ready."
        )
        reply_delivery.provider_message_id = await presenter.finalize(final_reply)
        if not streamed.error:
            await record_agent_reply(
                session, connection=connection, participant=participant, text=final_reply
            )
        reply_delivery.kind = "message"
        reply_delivery.message_text = final_reply
        reply_delivery.status = "failed" if streamed.error else "sent"
        if streamed.error:
            if presenter.progress_message_id:
                progress_delivery.message_text = await presenter.fail_progress()
                progress_delivery.status = "failed"
        else:
            if presenter.progress_message_id:
                progress_delivery.message_text = await presenter.complete_progress()
        # The turn is terminal. Only pending approvals keep an active revision
        # pinned so a resume cannot be affected by a later domain publish.
        conversation.active_revision = 0
    await session.commit()
    return "failed" if streamed.error else "completed"


async def _send_approval(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    session_id: str,
    live_revision: int,
    presenter: LiveResponsePresenter,
    actions: list[dict[str, Any]],
) -> str:
    approval = ChannelApproval(
        connection_id=connection.id,
        participant_id=participant.id,
        session_id=session_id,
        action_requests=actions,
        live_revision=live_revision,
        expires_at=datetime.now(UTC).replace(tzinfo=None)
        + timedelta(seconds=get_channel_settings().APPROVAL_TTL_SECONDS),
        provider_message_id="",
    )
    session.add(approval)
    await session.flush()
    plural = len(actions) > 1
    buttons = [
        [
            {
                "text": "Approve all" if plural else "Approve",
                "callback_data": f"approval:{approval.id}:approve",
            },
            {
                "text": "Reject all" if plural else "Reject",
                "callback_data": f"approval:{approval.id}:reject",
            },
        ]
    ]
    await presenter.await_approval()
    approval.provider_message_id = await presenter.replace_with_approval(
        _approval_preview(actions), buttons
    )
    await session.commit()
    return approval.provider_message_id


async def _pending_approval(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    session_id: str,
) -> ChannelApproval | None:
    approval = (
        (
            await session.execute(
                select(ChannelApproval)
                .where(
                    ChannelApproval.connection_id == connection.id,
                    ChannelApproval.participant_id == participant.id,
                    ChannelApproval.session_id == session_id,
                    ChannelApproval.status.in_(("pending", "processing")),
                )
                .order_by(ChannelApproval.created_at.desc())
                .limit(1)
            )
        )
        .scalars()
        .first()
    )
    if approval is not None and approval.expires_at <= datetime.utcnow():
        approval.status = "expired"
        approval.resolved_at = datetime.utcnow()
        await session.flush()
        return None
    return approval


async def _pending_approval_reminder(
    provider: Any, token: str, chat_id: str, provider_name: str
) -> None:
    instruction = (
        "Reply 1 to approve or 2 to reject before sending another request."
        if provider_name == "whatsapp"
        else "Please tap Approve or Reject before sending another request."
    )
    await provider.send_message(
        token,
        chat_id,
        "A change is waiting for your review above. "
        f"{instruction} Send /stop only if you want to cancel that pending change.",
    )


async def _cancel_pending_approval(
    session: AsyncSession,
    conversation: ChannelConversation,
    approval: ChannelApproval,
    provider: Any,
    token: str,
    chat_id: str,
) -> None:
    """Cancel a visible channel review without executing the gated action."""
    if approval.status == "processing":
        await provider.send_message(
            token,
            chat_id,
            "That change is already being processed, so it can no longer be cancelled. "
            "I will post the result here shortly.",
        )
        return

    approval.status = "cancelled"
    approval.resolved_at = datetime.utcnow()
    conversation.active_revision = 0
    await session.commit()

    if approval.provider_message_id:
        try:
            await provider.edit_message(
                token,
                chat_id,
                approval.provider_message_id,
                "Cancelled. No external change was made.",
                buttons=[],
            )
        except RuntimeError as error:
            if getattr(error, "is_transient", False):
                raise

    await provider.send_message(
        token,
        chat_id,
        "The pending change has been cancelled. You can send a new request now.",
    )


def _approval_preview(actions: list[dict[str, Any]]) -> str:
    """Show the impact while keeping credentials and raw arguments private."""
    plural = len(actions) > 1
    title = "Review these changes" if plural else "Review this change"
    lines = [f"**{title}**", "This will change data in an external system."]
    for action in actions[:3]:
        raw_args = action.get("args")
        args = cast("dict[str, Any]", raw_args) if isinstance(raw_args, dict) else {}
        name = str(action.get("name") or "external change").replace("_", " ")
        details = _safe_action_details(args)
        lines.append(f"• **{name.capitalize()}**{f': {details}' if details else ''}")
    if len(actions) > 3:
        lines.append(f"• Plus {len(actions) - 3} more change(s)")
    lines.append("Use the buttons below to continue or cancel.")
    return "\n".join(lines)


def _safe_action_details(args: dict[str, Any]) -> str:
    allowed = (
        "owner",
        "repo",
        "repository",
        "branch",
        "from_branch",
        "path",
        "title",
        "name",
        "number",
    )
    parts: list[str] = []
    for key in allowed:
        value = args.get(key)
        if value in (None, ""):
            continue
        safe = str(value).replace("\n", " ").strip()[:100]
        if key == "owner" and args.get("repo"):
            continue
        if key == "repo" and args.get("owner"):
            safe = f"{args['owner']}/{safe}"
        parts.append(safe)
        if len(parts) == 3:
            break
    return " · ".join(parts)


def _sse_frames(raw: str | bytes) -> list[tuple[str, dict[str, Any]]]:
    """Compatibility helper for focused parser tests and legacy callers."""
    text = raw.decode() if isinstance(raw, bytes) else raw
    return _parse_frames(text.replace("\r\n", "\n").split("\n\n"))


async def _resolve_whatsapp_identity(
    provider: Any, token: str, inbound: InboundText | InboundCallback | InboundUnsupportedContent
) -> InboundText | InboundCallback | InboundUnsupportedContent:
    resolve = getattr(provider, "resolve_inbound_identity", None)
    if resolve is None:
        return inbound
    resolved = await resolve(token, inbound)
    return cast("InboundText | InboundCallback | InboundUnsupportedContent", resolved)


async def _participant(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundText | InboundCallback | InboundUnsupportedContent,
) -> ChannelParticipant | None:
    participant = (
        await session.execute(
            select(ChannelParticipant).where(
                ChannelParticipant.connection_id == connection.id,
                ChannelParticipant.provider_user_id == inbound.user_id,
            )
        )
    ).scalar_one_or_none()
    if participant is not None:
        return participant
    by_chat = (
        await session.execute(
            select(ChannelParticipant).where(
                ChannelParticipant.connection_id == connection.id,
                ChannelParticipant.provider_chat_id == inbound.chat_id,
            )
        )
    ).scalar_one_or_none()
    if by_chat is None:
        return None
    if inbound.user_id != by_chat.provider_user_id:
        by_chat.provider_user_id = inbound.user_id
    return by_chat


def _requires_invite(connection: ChannelConnection) -> bool:
    """Telegram enrollment is invite-gated; QR-paired WhatsApp is inbound-open."""
    return connection.provider == "telegram"


async def _enrol_open_participant(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundText,
    existing: ChannelParticipant | None,
) -> ChannelParticipant | None:
    """Enroll a private WhatsApp chat without applying Telegram invite policy."""
    if existing is not None:
        return None if existing.blocked else existing
    participant = ChannelParticipant(
        connection_id=connection.id,
        provider_user_id=inbound.user_id,
        provider_chat_id=inbound.chat_id,
        display_name=inbound.display_name,
    )
    session.add(participant)
    await session.flush()
    await _new_conversation(session, connection, participant)
    await session.commit()
    provider = get_provider(connection.provider)
    welcome = str(
        (connection.live_config or {}).get("welcome_message")
        or f"You're connected to {connection.display_name or 'this assistant'}. Send a text message to get started."
    )
    try:
        await provider.send_message(
            decrypt_credential(connection.credential_encrypted),
            inbound.chat_id,
            welcome,
            quick_replies=_conversation_keyboard(connection.live_config or {}),
        )
    except Exception as exc:  # noqa: BLE001 - a greeting must never block the real answer
        # The participant is already enrolled and committed; the customer's actual
        # question still gets answered by the turn that follows.
        log.warning(
            "channel_welcome_failed",
            connection_id=connection.id,
            error_type=type(exc).__name__,
        )
    return participant


async def _approval_action(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    callback_data: str,
) -> tuple[str | None, str | None]:
    """Resolve Telegram callbacks and WAHA poll/numeric replies to one approval."""
    parts = callback_data.split(":")
    if len(parts) == 3 and parts[0] == "approval" and parts[2] in {"approve", "reject"}:
        return parts[1], parts[2]
    decision: str | None = None
    message_id = ""
    if len(parts) >= 3 and parts[0] == "wa-poll" and parts[2] in {"approve", "reject"}:
        message_id, decision = parts[1], parts[2]
    elif len(parts) >= 2 and parts[0] == "wa-ordinal" and parts[1] in {"1", "2"}:
        decision = "approve" if parts[1] == "1" else "reject"
    if decision is None:
        return None, None
    query = select(ChannelApproval.id).where(
        ChannelApproval.connection_id == connection.id,
        ChannelApproval.participant_id == participant.id,
        ChannelApproval.status == "pending",
    )
    if message_id:
        query = query.where(ChannelApproval.provider_message_id == message_id)
    approval_id = (
        await session.execute(query.order_by(ChannelApproval.created_at.desc()).limit(1))
    ).scalar_one_or_none()
    return approval_id, decision


async def _start(
    session: AsyncSession,
    connection: ChannelConnection,
    inbound: InboundText,
    token: str,
    existing: ChannelParticipant | None,
) -> None:
    provider = get_provider(connection.provider)
    if existing:
        await provider.send_message(
            decrypt_credential(connection.credential_encrypted),
            inbound.chat_id,
            "You are already connected. Send a message to continue.",
        )
        return
    if not token:
        assistant_name = connection.display_name or "This assistant"
        await provider.send_message(
            decrypt_credential(connection.credential_encrypted),
            inbound.chat_id,
            f"Welcome to {assistant_name}. This is a private, text-only assistant. Open the "
            "invitation link shared by your administrator, or paste its invitation code as your "
            "next message. You can also send /start followed by a space and the code.",
        )
        return
    invite = await _valid_invite(session, connection.id, token)
    if invite is None:
        await provider.send_message(
            decrypt_credential(connection.credential_encrypted),
            inbound.chat_id,
            "This is a private assistant. Open the invitation link shared by your administrator "
            "to begin a secure conversation.",
        )
        return
    participant = ChannelParticipant(
        connection_id=connection.id,
        provider_user_id=inbound.user_id,
        provider_chat_id=inbound.chat_id,
        display_name=inbound.display_name,
        invite_id=invite.id,
    )
    invite.use_count += 1
    session.add(participant)
    await session.flush()
    await _new_conversation(session, connection, participant)
    await session.commit()
    welcome = str(
        (connection.live_config or {}).get("welcome_message")
        or (
            f"You're connected to {connection.display_name or 'this assistant'}. "
            "Send a text message to get started. Files and media are not supported yet."
        )
    )
    await provider.send_message(
        decrypt_credential(connection.credential_encrypted),
        inbound.chat_id,
        welcome,
        quick_replies=_conversation_keyboard(connection.live_config or {}),
    )


def _looks_like_invite_code(value: str) -> bool:
    """Avoid costly password-hash checks for ordinary messages from strangers."""
    code = value.strip()
    return 16 <= len(code) <= 128 and code.replace("-", "").replace("_", "").isalnum()


def _conversation_keyboard(config: dict[str, Any]) -> list[list[str]]:
    prompts = [str(prompt).strip()[:64] for prompt in config.get("suggested_prompts") or []]
    prompts = [prompt for prompt in prompts if prompt]
    rows = [prompts[index : index + 2] for index in range(0, len(prompts), 2)]
    return [*rows, ["/new", "/status"], ["/help", "/stop"]]


async def _valid_invite(
    session: AsyncSession, connection_id: str, token: str
) -> ChannelInvite | None:
    invites = (
        (
            await session.execute(
                select(ChannelInvite)
                .where(ChannelInvite.connection_id == connection_id)
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    now = datetime.utcnow()
    for invite in invites:
        if (
            not invite.revoked
            and invite.use_count < invite.max_uses
            and (invite.expires_at is None or invite.expires_at > now)
            and verify_public_secret(token, invite.token_hash)
        ):
            return invite
    return None


async def _conversation(
    session: AsyncSession, connection: ChannelConnection, participant: ChannelParticipant
) -> ChannelConversation:
    existing = (
        await session.execute(
            select(ChannelConversation).where(
                ChannelConversation.connection_id == connection.id,
                ChannelConversation.participant_id == participant.id,
            )
        )
    ).scalar_one_or_none()
    return existing or await _new_conversation(session, connection, participant)


async def _conversation_for_session(session: AsyncSession, session_id: str) -> ChannelConversation:
    conversation = (
        await session.execute(
            select(ChannelConversation).where(ChannelConversation.session_id == session_id)
        )
    ).scalar_one_or_none()
    if conversation is None:
        raise RuntimeError("channel approval conversation no longer exists")
    return conversation


async def _pinned_revision(
    session: AsyncSession, domain: str, pinned_revision: int
) -> tuple[int, dict[str, Any]]:
    deployment = await session.get(DomainDeployment, domain)
    if deployment is None:
        raise RuntimeError("domain deployment is unavailable")
    revision = pinned_revision or deployment.live_revision
    if revision == deployment.live_revision:
        return revision, dict(deployment.live_snapshot or {})
    record = (
        await session.execute(
            select(DomainDeploymentRevision).where(
                DomainDeploymentRevision.domain == domain,
                DomainDeploymentRevision.revision == revision,
            )
        )
    ).scalar_one_or_none()
    if record is None:
        raise RuntimeError("the revision for this channel conversation is unavailable")
    return revision, dict(record.snapshot or {})


async def _new_conversation(
    session: AsyncSession, connection: ChannelConnection, participant: ChannelParticipant
) -> ChannelConversation:
    session_id = str(uuid4())
    # ChannelConversation owns a normal Harness session rather than a
    # provider-only transcript. Insert both rows together so PostgreSQL's FK
    # is satisfied before the turn service persists its first message.
    chat_session = ChatSession(
        id=session_id,
        user_id=f"{_provider_name(connection)}:{connection.id}:{participant.id}",
        domain=connection.domain,
        title=f"New {_provider_name(connection).title()} conversation",
    )
    session.add(chat_session)
    # ChannelConversation has an FK to chat_sessions, but the ORM models do
    # not have a relationship that lets SQLAlchemy infer insert order.
    await session.flush([chat_session])
    persisted_session = (
        await session.execute(select(ChatSession.id).where(ChatSession.id == session_id))
    ).scalar_one_or_none()
    if persisted_session != session_id:
        raise RuntimeError("could not create the channel chat session; run Alembic upgrade head")
    conversation = ChannelConversation(
        connection_id=connection.id, participant_id=participant.id, session_id=session_id
    )
    session.add(conversation)
    await session.flush()
    return conversation


async def _restart_conversation(
    session: AsyncSession,
    connection: ChannelConnection,
    participant: ChannelParticipant,
    conversation: ChannelConversation,
) -> ChannelConversation:
    """Give a participant a fresh Harness thread without duplicating its channel mapping."""
    session_id = str(uuid4())
    chat_session = ChatSession(
        id=session_id,
        user_id=f"{_provider_name(connection)}:{connection.id}:{participant.id}",
        domain=connection.domain,
        title=f"New {_provider_name(connection).title()} conversation",
    )
    session.add(chat_session)
    await session.flush([chat_session])
    conversation.session_id = session_id
    conversation.active_revision = 0
    await session.flush()
    return conversation


async def _is_first_turn(session: AsyncSession, session_id: str) -> bool:
    """True when this thread has no recorded messages yet.

    Read from the durable transcript rather than tracked on the conversation
    row: a worker restart between recording a message and updating a counter
    would otherwise re-send the marker mid-conversation.
    """
    from src.models.chat_message import ChatMessage

    existing = (
        await session.execute(
            select(ChatMessage.id).where(ChatMessage.session_id == session_id).limit(1)
        )
    ).scalar_one_or_none()
    return existing is None
