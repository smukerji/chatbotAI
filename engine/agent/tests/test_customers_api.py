"""Customer memory API (engine key, scoped per bot): list, detail, edit, notes, merge, delete."""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

import src.core.db as core_db
from src.api.deps import get_session
from src.api.routes import customers as customers_routes
from src.models.base import Base
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
from src.models.customer import (
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.models.domain import Domain
from src.services import customer_capture
from src.services.customer_capture import capture_channel_message, capture_tool_contact

KEY = {"X-Engine-Key": "test-key"}
WA = SimpleNamespace(provider="whatsapp", domain="gym")


class FakeCheckpointer:
    def __init__(self):
        self.deleted: list[str] = []

    async def adelete_thread(self, thread_id: str) -> None:
        self.deleted.append(thread_id)


@pytest.fixture
async def env(monkeypatch):
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    tables = [
        Domain.__table__, Customer.__table__, CustomerIdentity.__table__, CustomerMergeLog.__table__,
        CustomerSession.__table__, CustomerNote.__table__, ChatSession.__table__, ChatMessage.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
    mk = async_sessionmaker(engine, expire_on_commit=False)
    async with mk() as s:
        s.add(Domain(id="d1", name="gym", external_bot_id="bot-1", created_by_user_id="o"))
        s.add(Domain(id="d2", name="salon", external_bot_id="bot-2", created_by_user_id="o"))
        await s.commit()
    monkeypatch.setattr(customer_capture, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(core_db, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(
        "src.api.routes.engine.get_app_settings", lambda: SimpleNamespace(ENGINE_API_KEY="test-key")
    )

    app = FastAPI()
    app.include_router(customers_routes.router)
    checkpointer = FakeCheckpointer()
    app.state.agent_runtime = SimpleNamespace(checkpointer=checkpointer)

    async def _session():
        async with mk() as s:
            yield s

    app.dependency_overrides[get_session] = _session
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
        yield SimpleNamespace(client=client, mk=mk, checkpointer=checkpointer)
    await engine.dispose()


async def _jane(env, session_id="s1"):
    cid = await capture_channel_message(
        WA, SimpleNamespace(provider_user_id="919820000000", display_name="Jane"), session_id
    )
    async with env.mk() as s:
        s.add(ChatSession(id=session_id, user_id="u", domain="gym"))
        s.add(ChatMessage(session_id=session_id, role="user", text="[channel: whatsapp]\nhi"))
        await s.commit()
    return cid


async def test_requires_engine_key(env):
    r = await env.client.get("/engine/bots/bot-1/customers")
    assert r.status_code == 401
    r = await env.client.get("/engine/bots/nope/customers", headers=KEY)
    assert r.status_code == 404


async def test_list_search_and_detail(env):
    cid = await _jane(env)
    await capture_channel_message(WA, SimpleNamespace(provider_user_id="85291234567", display_name="Ravi"), "s2")

    r = await env.client.get("/engine/bots/bot-1/customers", headers=KEY)
    assert r.status_code == 200 and r.json()["total"] == 2
    for q in ("jan", "9820", "whatsapp:9198"):
        items = (await env.client.get("/engine/bots/bot-1/customers", params={"q": q}, headers=KEY)).json()["items"]
        assert [i["id"] for i in items] == [cid], q
    jane = items[0]
    assert jane["channels"] == ["whatsapp"] and jane["conversations"] == 1

    d = (await env.client.get(f"/engine/bots/bot-1/customers/{cid}", headers=KEY)).json()
    assert d["display_name"] == "Jane"
    assert {i["kind"] for i in d["identities"]} == {"phone", "channel"}
    assert d["conversations"][0]["verified"] is True
    assert any(e["type"] == "message" and e["text"] == "hi" for e in d["timeline"])

    # another business can't see it
    assert (await env.client.get(f"/engine/bots/bot-2/customers/{cid}", headers=KEY)).status_code == 404
    assert (await env.client.get("/engine/bots/bot-2/customers", headers=KEY)).json()["total"] == 0


async def test_edit_customer_and_notes(env):
    cid = await _jane(env)
    base = f"/engine/bots/bot-1/customers/{cid}"
    r = await env.client.patch(base, json={"display_name": "Jane Doe", "tags": ["VIP", "vip", " yoga "]}, headers=KEY)
    assert r.json()["display_name"] == "Jane Doe" and r.json()["tags"] == ["VIP", "yoga"]

    note = (await env.client.post(f"{base}/notes", json={"text": "Pays by bank transfer"}, headers=KEY)).json()
    assert note["source"] == "owner" and note["verified"] is True
    r = await env.client.patch(f"{base}/notes/{note['id']}", json={"text": "Pays by UPI"}, headers=KEY)
    assert r.json()["text"] == "Pays by UPI"
    assert (await env.client.delete(f"{base}/notes/{note['id']}", headers=KEY)).status_code == 204
    assert (await env.client.delete(f"{base}/notes/{note['id']}", headers=KEY)).status_code == 404

    phone = next(i for i in (await env.client.get(base, headers=KEY)).json()["identities"] if i["kind"] == "phone")
    assert (await env.client.delete(f"{base}/identities/{phone['id']}", headers=KEY)).status_code == 204
    kinds = [i["kind"] for i in (await env.client.get(base, headers=KEY)).json()["identities"]]
    assert kinds == ["channel"]


async def test_owner_merge_and_undo(env):
    jane = await _jane(env)
    other = await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"email": "jane@x.com", "name": "J"}, session_id="w1",
        relayed={"threadId": "t1", "channel": "web", "verifiedPhone": ""},
    )
    r = await env.client.post(f"/engine/bots/bot-1/customers/{jane}/merge", json={"other_id": other}, headers=KEY)
    assert r.status_code == 200
    merge_id = r.json()["merge_id"]
    assert (await env.client.get("/engine/bots/bot-1/customers", headers=KEY)).json()["total"] == 1
    again = await env.client.post(f"/engine/bots/bot-1/customers/{jane}/merge", json={"other_id": other}, headers=KEY)
    assert again.status_code == 409  # already the same customer

    assert (await env.client.post(f"/engine/bots/bot-2/customers/merges/{merge_id}/undo", headers=KEY)).status_code == 404
    r = await env.client.post(f"/engine/bots/bot-1/customers/merges/{merge_id}/undo", headers=KEY)
    assert r.json() == {"restored_id": other}
    assert (await env.client.get("/engine/bots/bot-1/customers", headers=KEY)).json()["total"] == 2
    r = await env.client.post(f"/engine/bots/bot-1/customers/merges/{merge_id}/undo", headers=KEY)
    assert r.status_code == 409


async def test_delete_keeps_chats_unless_asked(env):
    cid = await _jane(env)
    r = await env.client.delete(f"/engine/bots/bot-1/customers/{cid}", headers=KEY)
    assert r.json() == {"deleted": True, "conversations_erased": 0, "agent_threads_erased": 0}
    async with env.mk() as s:
        assert len((await s.execute(select(ChatMessage))).scalars().all()) == 1

    cid = await _jane(env, "s9")
    r = await env.client.delete(
        f"/engine/bots/bot-1/customers/{cid}", params={"erase_conversations": "true"}, headers=KEY
    )
    assert r.json()["conversations_erased"] == 1 and env.checkpointer.deleted == ["s9"]
    async with env.mk() as s:
        left = (await s.execute(select(ChatMessage.session_id))).scalars().all()
    assert left == ["s1"]
    assert (await env.client.delete(f"/engine/bots/bot-1/customers/{cid}", headers=KEY)).status_code == 404


async def test_owner_marks_open_item_done(env):
    from datetime import datetime

    from src.models.customer import FACT, OPEN_ITEM

    cid = await _jane(env)
    async with env.mk() as s:
        item = CustomerNote(domain_id="d1", customer_id=cid, kind=OPEN_ITEM, text="Send the class timetable",
                            source="summary", verified=True, session_id="s1", created_at=datetime(2026, 12, 1))
        fact = CustomerNote(domain_id="d1", customer_id=cid, kind=FACT, text="Likes mornings",
                            source="agent", verified=True, created_at=datetime(2026, 12, 1))
        s.add_all([item, fact])
        await s.commit()
    base = f"/engine/bots/bot-1/customers/{cid}"
    assert [o["text"] for o in (await env.client.get(base, headers=KEY)).json()["open_items"]] == [
        "Send the class timetable"
    ]

    r = await env.client.post(f"{base}/open-items/{item.id}/resolve", headers=KEY)
    assert r.status_code == 200 and r.json()["resolved_at"]
    first = r.json()["resolved_at"]
    detail = (await env.client.get(base, headers=KEY)).json()
    assert detail["open_items"] == []
    done = next(e for e in detail["timeline"] if e.get("id") == item.id)
    assert done["resolved_at"] == first
    # resolving again keeps the first time; a fact or another business's bot can't be resolved
    assert (await env.client.post(f"{base}/open-items/{item.id}/resolve", headers=KEY)).json()["resolved_at"] == first
    assert (await env.client.post(f"{base}/open-items/{fact.id}/resolve", headers=KEY)).status_code == 404
    other = f"/engine/bots/bot-2/customers/{cid}/open-items/{item.id}/resolve"
    assert (await env.client.post(other, headers=KEY)).status_code == 404
