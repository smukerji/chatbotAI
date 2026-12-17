"""Feed customer memory from what already happens: messages, leads, bookings.

Three entry points, one per way a customer reaches the engine:
- ``capture_channel_message``: a message on an engine channel (WhatsApp Cloud, ...).
  WhatsApp vouches for the sender's number, so the phone is stored as verified.
- ``capture_app_turn``: a turn relayed by the Torri app (web widget, QR WhatsApp, ...).
  An anonymous web visitor is only looked up, never created, until they share a phone
  or email; a phone the app's channel vouches for creates/links the customer.
- ``capture_tool_contact``: the agent saved a lead or made a booking with the contact
  details the customer typed; those link the current conversation to that person.

Every call runs in its own short transaction and never raises: remembering a customer
must never break or slow a reply.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from src.core.db import get_sessionmaker
from src.models.customer import BOOKING, CHANNEL, EMAIL, LEAD, PHONE
from src.models.domain import Domain
from src.services.customer_memory import add_note
from src.services.customers import Identity, channel_key, resolve_customer

if TYPE_CHECKING:
    from src.models.channel import ChannelConnection, ChannelParticipant

log = structlog.get_logger(__name__)

# Tools whose arguments carry contact details the customer gave, and where they sit.
_CONTACT_ARGS: dict[str, tuple[str, str, str, str]] = {
    # tool: (name key, email key, phone key, source)
    "save_lead": ("name", "email", "phone", LEAD),
    "create_booking": ("customerName", "customerEmail", "customerPhone", BOOKING),
}

# App channels whose thread id is the sender's own account (not a browser session).
_ACCOUNT_CHANNELS = ("telegram", "slack")


def _is_whatsapp(provider: str) -> bool:
    return (provider or "").lower().startswith("whatsapp")


def tool_contact(tool: str, args: dict[str, Any] | None) -> tuple[list[Identity], str]:
    """Identities + name a lead/booking tool call carries ([] for other tools)."""
    keys = _CONTACT_ARGS.get(tool)
    if not keys or not isinstance(args, dict):
        return [], ""
    name_key, email_key, phone_key, source = keys
    out: list[Identity] = []
    if isinstance(args.get(email_key), str) and args[email_key].strip():
        out.append(Identity(EMAIL, args[email_key], source))
    if isinstance(args.get(phone_key), str) and args[phone_key].strip():
        out.append(Identity(PHONE, args[phone_key], source))
    name = args.get(name_key)
    return out, name.strip() if isinstance(name, str) else ""


def tool_note(tool: str, args: dict[str, Any] | None) -> str:
    """One line for the customer's timeline about what the agent just did."""
    args = args if isinstance(args, dict) else {}

    def arg(key: str) -> str:
        value = args.get(key)
        return value.strip() if isinstance(value, str) else ""

    if tool == "create_booking":
        what = arg("serviceType") or "an appointment"
        when = arg("dateTime").replace("T", " ")[:16]
        return f"Booked {what}" + (f" for {when}" if when else "") + (f". {arg('notes')}" if arg("notes") else "")
    if tool == "save_lead":
        return "Saved as a lead" + (f": {arg('notes')}" if arg("notes") else "")
    return ""


def app_turn_trusted(channel: str, verified_phone: str) -> bool:
    return bool(verified_phone) or (channel or "").lower() in _ACCOUNT_CHANNELS


def app_turn_identities(channel: str, thread_id: str, verified_phone: str) -> list[Identity]:
    channel = (channel or "web").lower()
    out: list[Identity] = []
    key = channel_key(channel, thread_id)
    if key:
        out.append(Identity(CHANNEL, key, channel, verified=True))
    if verified_phone:
        out.append(Identity(PHONE, verified_phone, channel, verified=True))
    return out


async def _domain_id(session: Any, *, name: str | None = None, external_bot_id: str | None = None) -> str | None:
    query = select(Domain.id)
    query = query.where(Domain.name == name) if name else query.where(Domain.external_bot_id == external_bot_id)
    return (await session.execute(query)).scalar_one_or_none()


async def _remember(
    *,
    domain_name: str | None = None,
    domain_id: str | None = None,
    external_bot_id: str | None = None,
    identities: list[Identity],
    display_name: str = "",
    create: bool = True,
    session_id: str | None = None,
    channel: str = "",
    trusted: bool = False,
    note: tuple[str, str] | None = None,
    visitor: str = "",
) -> str | None:
    """Resolve and commit in a fresh session. Returns the customer id, or None."""
    if not identities and not session_id:
        return None
    for attempt in (1, 2):  # a parallel first message can win the unique identity row
        try:
            async with get_sessionmaker()() as session:
                did = domain_id or await _domain_id(session, name=domain_name, external_bot_id=external_bot_id)
                if not did:
                    return None
                customer = await resolve_customer(
                    session, did, identities, display_name=display_name, create=create,
                    session_id=session_id, channel=channel, trusted=trusted, visitor=visitor,
                )
                if customer is not None and note is not None:
                    link_trusted = trusted
                    if session_id and not trusted:
                        from src.services.customer_memory import customer_for_session

                        found = await customer_for_session(session, session_id)
                        link_trusted = bool(found and found.link.trusted)
                    await add_note(
                        session, customer, kind=note[0], text=note[1], source="agent",
                        verified=link_trusted, session_id=session_id,
                    )
                await session.commit()
                return customer.id if customer else None
        except IntegrityError:
            if attempt == 2:
                log.warning("customer_capture_conflict")
        except Exception as exc:  # never let memory break a reply
            log.warning("customer_capture_failed", error=str(exc)[:200])
            return None
    return None


async def capture_channel_message(
    connection: ChannelConnection, participant: ChannelParticipant, session_id: str | None = None
) -> str | None:
    """A customer wrote on an engine channel (the channel proves who they are)."""
    provider = connection.provider or ""
    identities: list[Identity] = []
    key = channel_key(provider, participant.provider_user_id)
    if key:
        identities.append(Identity(CHANNEL, key, provider, verified=True))
    if _is_whatsapp(provider):
        identities.append(Identity(PHONE, participant.provider_user_id, provider, verified=True))
    return await _remember(
        domain_name=connection.domain,
        identities=identities,
        display_name=participant.display_name or "",
        session_id=session_id,
        channel=provider,
        trusted=True,
    )


async def capture_app_turn(
    *,
    domain_id: str,
    channel: str,
    thread_id: str,
    verified_phone: str,
    session_id: str | None = None,
    visitor_id: str = "",
) -> str | None:
    """A customer wrote through a Torri app channel."""
    identities = app_turn_identities(channel, thread_id, verified_phone)
    trusted = app_turn_trusted(channel, verified_phone)
    return await _remember(
        domain_id=domain_id, identities=identities, create=trusted,
        session_id=session_id, channel=(channel or "web").lower(), trusted=trusted,
        visitor=visitor_id,
    )


async def capture_tool_contact(
    *,
    bot_id: str,
    tool: str,
    args: dict[str, Any] | None,
    session_id: str | None,
    relayed: dict[str, str] | None = None,
) -> str | None:
    """The agent saved a lead / made a booking: link this conversation to that person
    and note it on their timeline.

    ``relayed`` is the app's turn identity for a turn the Torri app relayed (its own
    thread id / channel / vouched phone); None for an engine channel conversation, which
    is already linked to its customer by ``session_id``.
    """
    if tool == VERIFY_EMAIL_TOOL:
        return await capture_verified_email(
            bot_id=bot_id, args=args, session_id=session_id, relayed=relayed
        )
    contact, name = tool_contact(tool, args)
    if not contact and not session_id:
        return None
    identities = list(contact)
    channel = ""
    visitor = ""
    if relayed:
        channel = (relayed.get("channel") or "web").lower()
        visitor = relayed.get("visitorId") or ""
        identities += app_turn_identities(
            channel, relayed.get("threadId") or "", relayed.get("verifiedPhone") or ""
        )
    text = tool_note(tool, args)
    kind = BOOKING if tool == "create_booking" else LEAD
    return await _remember(
        external_bot_id=bot_id, identities=identities, display_name=name,
        session_id=session_id, channel=channel, note=(kind, text) if text else None,
        # Without a phone/email only an already-known customer is updated (name, note).
        create=bool(contact), visitor=visitor,
    )


VERIFY_EMAIL_TOOL = "verify_email_code"


async def capture_verified_email(
    *,
    bot_id: str,
    args: dict[str, Any] | None,
    session_id: str | None,
    relayed: dict[str, str] | None,
) -> str | None:
    """The website visitor typed the code emailed to them (the app checked it): the email
    is proven theirs, so this conversation becomes trusted and joins that customer."""
    email = args.get("email") if isinstance(args, dict) else None
    if not isinstance(email, str) or not email.strip() or not session_id:
        return None
    channel = ((relayed or {}).get("channel") or "web").lower()
    identities = [Identity(EMAIL, email, "email_code", verified=True)]
    if relayed:
        identities += app_turn_identities(channel, relayed.get("threadId") or "", "")
    return await _remember(
        external_bot_id=bot_id, identities=identities, session_id=session_id,
        channel=channel, trusted=True, create=True,
        visitor=(relayed or {}).get("visitorId") or "",
    )
