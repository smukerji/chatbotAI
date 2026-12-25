"""The bot's model, sent with every app turn (chatbotAI #125).

An app turn with `model` runs on that Vercel AI Gateway model instead of the
published snapshot's, with a fallback to openai/gpt-4o when it fails. Turns
without `model`, and agents the engine manages itself, are unchanged.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, HumanMessage
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

import src.core.db as core_db
from src.agents import builder as builder_mod
from src.agents import runtime as runtime_mod
from src.agents.model_fallback import FALLBACK_MODEL, LoggedModelFallback
from src.api.chat import service as chat_service
from src.api.chat import turn_setup
from src.api.deps import get_session
from src.api.routes import engine as engine_routes
from src.connectors.torri_app import connector_name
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
from src.services import customer_capture

KEY = {"X-Engine-Key": "test-key"}
CLAUDE = "anthropic/claude-sonnet-5.6"
SNAPSHOT = {"llm": {"model_provider": "openai", "model_name": "gpt-4.1", "temperature": 0.3}}

# --- the route passes the model on, for the app's own agent only ----------------------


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
        # What PUT /concierge makes for a Torri bot...
        s.add(
            Domain(
                id="d1",
                name="concierge-bot-1",
                external_bot_id="bot-1",
                connector=connector_name("concierge-bot-1"),
                created_by_user_id="torri-app",
            )
        )
        # ...and an agent the engine manages itself, linked with PUT /link.
        s.add(
            Domain(
                id="d2",
                name="clinic",
                external_bot_id="bot-2",
                connector="clinic-api",
                created_by_user_id="o",
            )
        )
        await s.commit()
    monkeypatch.setattr(customer_capture, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(core_db, "get_sessionmaker", lambda: mk)
    monkeypatch.setattr(
        engine_routes, "get_app_settings", lambda: SimpleNamespace(ENGINE_API_KEY="test-key")
    )
    monkeypatch.setattr(engine_routes, "_gateway_key_set", lambda: True)

    seen: list[Any] = []

    async def fake_run_domain_chat(request, *, turn_model=None, **_):
        seen.append(turn_model)
        return ChatResponse(reply="Hi", session_id=request.session_id, domain=request.domain)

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
        yield SimpleNamespace(client=client, seen=seen)
    await engine.dispose()


async def test_app_turn_with_model_runs_on_it(env) -> None:
    turn = {"thread_id": "t1", "message": "Hello", "model": CLAUDE, "temperature": 0.2}
    r = await env.client.post("/engine/bots/bot-1/chat", json=turn, headers=KEY)
    assert r.status_code == 200
    assert env.seen == [turn_setup.TurnModel(model=CLAUDE, temperature=0.2, provider="vercel")]


async def test_stream_turn_with_model_runs_on_it(env) -> None:
    turn = {"thread_id": "t1", "message": "Hello", "model": CLAUDE}
    await env.client.post("/engine/bots/bot-1/chat/stream", json=turn, headers=KEY)
    assert env.seen == [turn_setup.TurnModel(model=CLAUDE, temperature=None)]


async def test_app_turn_without_model_uses_the_snapshot(env) -> None:
    r = await env.client.post(
        "/engine/bots/bot-1/chat", json={"thread_id": "t1", "message": "Hello"}, headers=KEY
    )
    assert r.status_code == 200
    assert env.seen == [None]


async def test_engine_managed_agent_keeps_its_own_model(env) -> None:
    turn = {"thread_id": "t1", "message": "Hello", "model": CLAUDE}
    r = await env.client.post("/engine/bots/bot-2/chat", json=turn, headers=KEY)
    assert r.status_code == 200
    assert env.seen == [None]


async def test_model_is_ignored_without_a_gateway_key(env, monkeypatch) -> None:
    monkeypatch.setattr(engine_routes, "_gateway_key_set", lambda: False)
    turn = {"thread_id": "t1", "message": "Hello", "model": CLAUDE}
    r = await env.client.post("/engine/bots/bot-1/chat", json=turn, headers=KEY)
    assert r.status_code == 200
    assert env.seen == [None]


@pytest.mark.parametrize(
    "extra",
    [
        {"model": "gpt-4o"},  # not a gateway name
        {"model": "openai/gpt 4o"},
        {"model": CLAUDE, "temperature": 3},
    ],
)
async def test_bad_model_or_temperature_is_rejected(env, extra) -> None:
    turn = {"thread_id": "t1", "message": "Hello", **extra}
    r = await env.client.post("/engine/bots/bot-1/chat", json=turn, headers=KEY)
    assert r.status_code == 422
    assert env.seen == []


# --- turn setup builds (and caches) the agent on that model ---------------------------


class _Plugin:
    name = "concierge-bot-1"
    agent_mode = "multi_agent"

    def tools(self) -> list[Any]:
        return []

    def subagents(self) -> list[Any]:
        return [{"name": "booking"}]


@pytest.fixture
def built(monkeypatch) -> list[dict[str, Any]]:
    """Every agent build_agent was asked for, with a real AgentRuntime cache in front."""
    calls: list[dict[str, Any]] = []

    def fake_build_agent(plugin, **kwargs):
        calls.append(kwargs)
        return object()

    registry = SimpleNamespace(resolve=lambda name: _Plugin())
    monkeypatch.setattr(runtime_mod, "build_agent", fake_build_agent)
    monkeypatch.setattr(runtime_mod, "domain_registry", registry)
    monkeypatch.setattr(turn_setup, "domain_registry", registry)

    async def no_disabled_tools(session, *, domain):
        return {}

    monkeypatch.setattr(turn_setup, "build_disabled_tools_by_connection", no_disabled_tools)
    return calls


def _runtime() -> runtime_mod.AgentRuntime:
    return runtime_mod.AgentRuntime(SimpleNamespace(store=None, checkpointer=None))


async def _agent(runtime, turn_model=None) -> Any:
    return await turn_setup._published_agent(
        runtime, "concierge-bot-1", None, SNAPSHOT, 1, turn_model
    )


async def test_turn_model_builds_the_agent_on_the_gateway(built) -> None:
    await _agent(_runtime(), turn_setup.TurnModel(model=CLAUDE, temperature=0.2))
    assert len(built) == 1
    assert built[0]["provider"] == "vercel"
    assert built[0]["model_name"] == CLAUDE
    assert built[0]["temperature"] == 0.2
    assert built[0]["fallback_model"] == FALLBACK_MODEL


async def test_turn_model_without_temperature_sends_none(built) -> None:
    await _agent(_runtime(), turn_setup.TurnModel(model="openai/gpt-5.5"))
    assert built[0]["temperature"] is None


async def test_no_turn_model_uses_the_snapshot_model(built) -> None:
    await _agent(_runtime())
    assert built[0]["provider"] == "openai"
    assert built[0]["model_name"] == "gpt-4.1"
    assert built[0]["temperature"] == 0.3
    assert built[0]["fallback_model"] is None


async def test_two_models_do_not_share_a_cached_agent(built) -> None:
    runtime = _runtime()
    claude = await _agent(runtime, turn_setup.TurnModel(model=CLAUDE))
    gemini = await _agent(runtime, turn_setup.TurnModel(model="google/gemini-3.8-flash"))
    again = await _agent(runtime, turn_setup.TurnModel(model=CLAUDE))
    snapshot = await _agent(runtime)
    assert claude is not gemini
    assert again is claude
    assert snapshot not in (claude, gemini)
    assert [c["model_name"] for c in built] == [CLAUDE, "google/gemini-3.8-flash", "gpt-4.1"]


def test_turn_llm_keeps_the_rest_of_the_snapshot() -> None:
    snapshot = {"llm": {**SNAPSHOT["llm"], "global_system_prompt": "Be kind"}}
    llm = turn_setup._turn_llm(snapshot, turn_setup.TurnModel(model=CLAUDE, temperature=None))
    assert llm == {
        "model_provider": "vercel",
        "model_name": CLAUDE,
        "temperature": None,
        "global_system_prompt": "Be kind",
    }
    assert snapshot["llm"]["model_name"] == "gpt-4.1"  # not changed in place


# --- build_agent puts the fallback on the root agent and every subagent ---------------


def test_build_agent_adds_the_fallback_everywhere(monkeypatch) -> None:
    captured: dict[str, Any] = {}
    models: list[tuple[Any, ...]] = []

    def fake_get_chat_model(provider, model, **kwargs):
        models.append((provider, model, kwargs))
        return SimpleNamespace(model_name=f"{provider}:{model}")

    monkeypatch.setattr(builder_mod, "get_chat_model", fake_get_chat_model)
    monkeypatch.setattr(builder_mod, "create_deep_agent", lambda **kw: captured.update(kw))
    monkeypatch.setattr(builder_mod, "_build_backend", lambda plugin, store: None)
    compiled = {"name": "compiled", "description": "", "runnable": object()}
    plugin = SimpleNamespace(
        name="concierge-bot-1",
        config=lambda: SimpleNamespace(guardrails=None, skills=[], permissions=[]),
        tools=lambda: [],
        middleware=lambda: [],
        subagents=lambda: [{"name": "booking", "middleware": ["own"]}, compiled],
    )
    monkeypatch.setattr(builder_mod, "agent_middleware", lambda *a, **k: [])

    builder_mod.build_agent(
        plugin,
        provider="vercel",
        model_name=CLAUDE,
        temperature=None,
        fallback_model=FALLBACK_MODEL,
    )

    assert captured["model"].model_name == f"vercel:{CLAUDE}"
    assert ("vercel", CLAUDE, {"temperature": None, "max_retries": 1}) in models
    assert ("vercel", FALLBACK_MODEL, {"temperature": 0.7}) in models
    fallback = captured["middleware"][-1]
    assert isinstance(fallback, LoggedModelFallback)
    booking, kept = captured["subagents"]
    assert booking["middleware"] == ["own", fallback]
    assert kept is compiled


def test_build_agent_without_fallback_is_unchanged(monkeypatch) -> None:
    captured: dict[str, Any] = {}
    monkeypatch.setattr(builder_mod, "get_chat_model", lambda p, m, **kw: (p, m, kw))
    monkeypatch.setattr(builder_mod, "create_deep_agent", lambda **kw: captured.update(kw))
    monkeypatch.setattr(builder_mod, "_build_backend", lambda plugin, store: None)
    monkeypatch.setattr(builder_mod, "agent_middleware", lambda *a, **k: [])
    sub = {"name": "booking"}
    plugin = SimpleNamespace(
        name="clinic",
        config=lambda: SimpleNamespace(guardrails=None, skills=[], permissions=[]),
        tools=lambda: [],
        middleware=lambda: [],
        subagents=lambda: [sub],
    )
    builder_mod.build_agent(plugin, provider="openai", model_name="gpt-4.1", temperature=0.3)
    assert captured["model"] == ("openai", "gpt-4.1", {"temperature": 0.3})
    assert captured["middleware"] == []
    assert captured["subagents"] == [sub]


# --- a failing model is retried on the fallback, and the failure is logged ------------


class _Broken(GenericFakeChatModel):
    """A model the gateway refuses, like a name it doesn't serve."""

    def _generate(self, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("model 'nope/missing' not found")

    async def _agenerate(self, *args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("model 'nope/missing' not found")


async def test_failed_model_falls_back_and_is_logged(capsys) -> None:
    backup = GenericFakeChatModel(messages=iter([AIMessage(content="We open at 9.")]))
    agent = create_agent(
        model=_Broken(messages=iter([])),
        middleware=[LoggedModelFallback(backup, domain="concierge-bot-1")],
    )
    result = await agent.ainvoke({"messages": [HumanMessage(content="When do you open?")]})
    assert result["messages"][-1].content == "We open at 9."
    out = capsys.readouterr().out
    assert "model_fallback" in out
    assert "concierge-bot-1" in out
