"""Customer memory capture: channel messages, app-relayed turns, lead/booking tool calls."""

from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from src.connectors.torri_app import _looks_failed
from src.models.base import Base
from src.models.customer import (
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.models.domain import Domain
from src.services import customer_capture
from src.services.customer_capture import (
    capture_app_turn,
    capture_channel_message,
    capture_tool_contact,
    tool_contact,
)


@pytest.fixture
async def maker(monkeypatch):
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    tables = [
        Domain.__table__, Customer.__table__, CustomerIdentity.__table__, CustomerMergeLog.__table__,
        CustomerSession.__table__, CustomerNote.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
    mk = async_sessionmaker(engine, expire_on_commit=False)
    async with mk() as s:
        s.add(Domain(id="d1", name="gym", external_bot_id="bot-1", created_by_user_id="owner"))
        await s.commit()
    monkeypatch.setattr(customer_capture, "get_sessionmaker", lambda: mk)
    yield mk
    await engine.dispose()


async def _customers(mk):
    async with mk() as s:
        return (await s.execute(select(Customer).where(Customer.merged_into_id.is_(None)))).scalars().all()


async def _identities(mk, customer_id):
    async with mk() as s:
        rows = (
            await s.execute(select(CustomerIdentity).where(CustomerIdentity.customer_id == customer_id))
        ).scalars().all()
        return sorted((r.kind, r.value, r.verified) for r in rows)


def test_tool_contact_reads_lead_and_booking_args():
    ids, name = tool_contact("save_lead", {"email": "A@x.com", "phone": "", "name": " Jane "})
    assert [(i.kind, i.value) for i in ids] == [("email", "A@x.com")] and name == "Jane"
    ids, name = tool_contact(
        "create_booking", {"customerName": "Ravi", "customerEmail": "r@x.com", "customerPhone": "+91 98200 00000"}
    )
    assert sorted(i.kind for i in ids) == ["email", "phone"] and name == "Ravi"
    assert tool_contact("find_product", {"email": "a@x.com"}) == ([], "")
    assert tool_contact("save_lead", None) == ([], "")


def test_failed_tool_results_are_detected():
    assert _looks_failed('{"success": false, "message": "Nothing to save"}')
    assert not _looks_failed('{"success": true}')
    assert not _looks_failed("plain text answer")


async def test_whatsapp_message_creates_verified_customer(maker):
    conn = SimpleNamespace(provider="whatsapp", domain="gym")
    who = SimpleNamespace(provider_user_id="919820000000", display_name="Jane")
    cid = await capture_channel_message(conn, who)
    assert cid
    assert await _identities(maker, cid) == [
        ("channel", "whatsapp:919820000000", True),
        ("phone", "919820000000", True),
    ]
    assert await capture_channel_message(conn, who) == cid  # same person next time
    (c,) = await _customers(maker)
    assert c.display_name == "Jane"


async def test_telegram_message_has_no_phone(maker):
    cid = await capture_channel_message(
        SimpleNamespace(provider="telegram", domain="gym"), SimpleNamespace(provider_user_id="555", display_name="")
    )
    assert await _identities(maker, cid) == [("channel", "telegram:555", True)]


async def test_unknown_business_is_ignored(maker):
    conn = SimpleNamespace(provider="whatsapp", domain="nope")
    assert await capture_channel_message(conn, SimpleNamespace(provider_user_id="919820000000", display_name="")) is None


async def test_anonymous_web_visitor_is_not_stored_until_they_share_contact(maker):
    assert await capture_app_turn(domain_id="d1", channel="web", thread_id="t1", verified_phone="") is None
    assert await _customers(maker) == []

    # the agent saves a lead with the email the visitor typed: now we know them
    turn = {"threadId": "t1", "channel": "web", "verifiedPhone": ""}
    cid = await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"email": "jane@x.com", "name": "Jane"}, session_id="s-web", relayed=turn
    )
    assert await _identities(maker, cid) == [("channel", "web:t1", True), ("email", "jane@x.com", False)]

    # next message on the same thread is recognised
    assert await capture_app_turn(domain_id="d1", channel="web", thread_id="t1", verified_phone="") == cid


async def test_web_lead_and_later_whatsapp_are_one_customer(maker):
    turn = {"threadId": "t1", "channel": "web", "verifiedPhone": ""}
    web = await capture_tool_contact(
        bot_id="bot-1", tool="create_booking",
        args={"customerName": "Jane", "customerEmail": "jane@x.com", "customerPhone": "+91 98200 00000"},
        session_id="s-web", relayed=turn,
    )
    wa = await capture_channel_message(
        SimpleNamespace(provider="whatsapp", domain="gym"),
        SimpleNamespace(provider_user_id="919820000000", display_name="J"),
    )
    assert wa == web
    (c,) = await _customers(maker)
    assert c.display_name == "Jane"
    kinds = [k for k, _, _ in await _identities(maker, web)]
    assert kinds == ["channel", "channel", "email", "phone"]


async def test_app_whatsapp_qr_turn_creates_customer_from_vouched_phone(maker):
    cid = await capture_app_turn(domain_id="d1", channel="whatsapp-qr", thread_id="919820000000@c.us", verified_phone="919820000000")
    assert cid
    assert ("phone", "919820000000", True) in await _identities(maker, cid)


async def test_capture_never_raises(maker, monkeypatch):
    def boom():
        raise RuntimeError("db down")

    monkeypatch.setattr(customer_capture, "get_sessionmaker", boom)
    conn = SimpleNamespace(provider="whatsapp", domain="gym")
    assert await capture_channel_message(conn, SimpleNamespace(provider_user_id="919820000000", display_name="")) is None
