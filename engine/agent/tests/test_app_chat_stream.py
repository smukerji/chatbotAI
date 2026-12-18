"""POST /engine/bots/{id}/chat/stream (chatbotAI #107): same auth, body and
pre-stream status codes as /chat; once a 200 starts, delta/done/error events.

The agent turn itself is faked at run_domain_chat, which keeps its real contract:
a StreamingResponse of harness SSE lines when the request asks to stream, a
ChatResponse otherwise.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

import src.core.db as core_db
from src.api.chat import service as chat_service
from src.api.chat.exceptions import ChatTurnAwaitingApproval
from src.api.chat.sse import begin_stream, sse_line
from src.api.deps import get_session
from src.api.routes import engine as engine_routes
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
from src.schemas.chat import ChatResponse
from src.schemas.sse_events import DoneEvent, TokenEvent
from src.services import customer_capture

KEY = {"X-Engine-Key": "test-key"}
TURN = {"thread_id": "t1", "message": "When do you open?"}


def _harness(*texts: str, reply: str) -> StreamingResponse:
    async def lines():
        begin_stream()
        for text in texts:
            yield sse_line(TokenEvent(text=text))
        yield sse_line(
            DoneEvent(
                reply=reply, session_id="s1", domain="gym", content_blocks=[], user_message_id="m1"
            )
        )

    return StreamingResponse(lines(), media_type="text/event-stream")


@pytest.fixture
async def env(monkeypatch):
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    tables = [
        Domain.__table__,
        Customer.__table__,
        CustomerIdentity.__table__,
        CustomerMergeLog.__table__,
        CustomerSession.__table__,
        CustomerNote.__table__,
        ChatSession.__table__,
        ChatMessage.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
    mk = async_sessionmaker(engine, expire_on_commit=False)
    async with mk() as s:
        s.add(Domain(id="d1", name="gym", external_bot_id="bot-1", created_by_user_id="o"))
        await s.commit()
    monkeypatch.setattr(customer_capture, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(core_db, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(
        engine_routes, "get_app_settings", lambda: SimpleNamespace(ENGINE_API_KEY="test-key")
    )

    turn: dict[str, Any] = {
        "run": lambda request: _harness("We open ", "at 9.", reply="We open at 9.")
    }

    async def fake_run_domain_chat(request, **_):
        result = turn["run"](request)
        if isinstance(result, Exception):
            raise result
        if not request.stream:
            return ChatResponse(
                reply="We open at 9.", session_id=request.session_id, domain=request.domain
            )
        return result

    monkeypatch.setattr(chat_service, "run_domain_chat", fake_run_domain_chat)

    app = FastAPI()
    app.include_router(engine_routes.router)
    app.state.agent_runtime = SimpleNamespace()

    async def _session():
        async with mk() as s:
            yield s

    app.dependency_overrides[get_session] = _session
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://t"
    ) as client:
        yield SimpleNamespace(client=client, turn=turn, mk=mk)
    await engine.dispose()


def _events(body: str) -> list[dict[str, Any]]:
    frames = [f for f in body.split("\n\n") if f]
    assert all(f.startswith("data: ") for f in frames), frames
    return [json.loads(f[len("data: ") :]) for f in frames]


async def test_linked_bot_streams_deltas_then_done(env) -> None:
    r = await env.client.post("/engine/bots/bot-1/chat/stream", json=TURN, headers=KEY)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    assert _events(r.text) == [
        {"type": "delta", "text": "We open "},
        {"type": "delta", "text": "at 9."},
        {
            "type": "done",
            "reply": "We open at 9.",
            "pending_actions": [],
            "timeline": [],
            "session_id": engine_routes.app_session_id("bot-1", "t1"),
        },
    ]


async def test_unlinked_bot_is_404_bot_not_linked_before_any_stream(env) -> None:
    r = await env.client.post("/engine/bots/nobody/chat/stream", json=TURN, headers=KEY)
    assert r.status_code == 404
    assert r.json() == {"detail": "bot not linked"}


async def test_same_engine_key_as_chat(env) -> None:
    r = await env.client.post(
        "/engine/bots/bot-1/chat/stream", json=TURN, headers={"X-Engine-Key": "nope"}
    )
    assert r.status_code == 401


async def test_thread_still_waiting_for_approval_reports_it_like_chat(env) -> None:
    # An earlier agent turn on this thread has a timeline of its own; it must
    # not be reported as this turn's (/chat sends an empty one).
    session_id = engine_routes.app_session_id("bot-1", "t1")
    async with env.mk() as s:
        s.add(ChatSession(id=session_id, user_id="torri-app:bot-1", domain="gym"))
        s.add(
            ChatMessage(
                session_id=session_id,
                role="agent",
                text="Booked.",
                tool_calls=[{"toolName": "create_booking", "status": "success", "startedAt": "1"}],
            )
        )
        await s.commit()
    held = [{"name": "create_booking", "args": {"dateTime": "2026-12-20T18:00:00"}}]
    env.turn["run"] = lambda request: ChatTurnAwaitingApproval("pending", action_requests=held)
    r = await env.client.post("/engine/bots/bot-1/chat/stream", json=TURN, headers=KEY)
    assert r.status_code == 200
    assert _events(r.text) == [
        {
            "type": "done",
            "reply": "",
            "pending_actions": held,
            "timeline": [],
            "session_id": session_id,
        }
    ]


async def test_message_and_decision_together_is_422_before_any_stream(env) -> None:
    body = {**TURN, "decision": {"type": "approve"}}
    r = await env.client.post("/engine/bots/bot-1/chat/stream", json=body, headers=KEY)
    assert r.status_code == 422


async def test_blocking_chat_still_answers_with_json(env) -> None:
    r = await env.client.post("/engine/bots/bot-1/chat", json=TURN, headers=KEY)
    assert r.status_code == 200
    body = r.json()
    assert (
        body["reply"] == "We open at 9."
        and body["pending_actions"] == []
        and body["timeline"] == []
    )
    r = await env.client.post("/engine/bots/nobody/chat", json=TURN, headers=KEY)
    assert (r.status_code, r.json()) == (404, {"detail": "bot not linked"})
