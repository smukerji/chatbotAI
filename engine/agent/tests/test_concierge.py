"""Torri Concierge: definition shape + the Torri-app connector's scoping."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from src.connectors import torri_app
from src.connectors.torri_app import TorriAppClient
from src.domains.concierge import BOOKING_WRITE_TOOLS, concierge_subagents, coordinator_prompt
from src.domains.schema import SubagentDef

_REAL_TURN_IDENTITY = torri_app._turn_identity


def test_specialists_validate_and_gate_booking_writes() -> None:
    defs = [SubagentDef.model_validate(s) for s in concierge_subagents(booking_approval=True, commerce=False)]
    names = [d.name for d in defs]
    assert names == ["knowledge-agent", "booking-agent", "customer-agent"]
    booking = next(d for d in defs if d.name == "booking-agent")
    assert set(booking.interrupt_on) == set(BOOKING_WRITE_TOOLS)
    # only the booking specialist holds write tools for bookings
    for d in defs:
        if d.name != "booking-agent":
            assert not set(d.tools) & set(BOOKING_WRITE_TOOLS)


def test_approval_off_and_commerce_on() -> None:
    defs = concierge_subagents(booking_approval=False, commerce=True)
    assert next(d for d in defs if d["name"] == "booking-agent")["interrupt_on"] == []
    assert defs[-1]["name"] == "commerce-agent"


def test_coordinator_prompt_carries_business() -> None:
    p = coordinator_prompt("Peak Fitness", "Open 6am-10pm.")
    assert "Peak Fitness" in p and "Open 6am-10pm." in p and "booking-agent" in p


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.method == "GET":
            return httpx.Response(200, json={"tools": [{"name": "get_lead", "description": "d",
                                                        "inputSchema": {"type": "object", "$schema": "x"}}]})
        return httpx.Response(200, json={"result": '{"success": true}'})


@pytest.fixture
def recorder(monkeypatch: pytest.MonkeyPatch) -> _Recorder:
    rec = _Recorder()
    real = httpx.AsyncClient

    def fake_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(rec.handler)
        return real(*args, **kwargs)

    monkeypatch.setattr(torri_app.httpx, "AsyncClient", fake_client)

    async def identity() -> dict[str, str]:
        return {"threadId": "sess-1", "channel": "whatsapp", "verifiedPhone": "15551234567"}

    monkeypatch.setattr(torri_app, "_turn_identity", identity)
    return rec


async def test_call_is_scoped_to_registered_bot(recorder: _Recorder) -> None:
    client = TorriAppClient("bot-A", base_url="http://app.test/", api_key="k")
    tools = await client.list_tools()
    assert "$schema" not in tools[0]["inputSchema"]
    # the model tries to address another bot — ignored
    result = await client.call_tool("get_lead", {"x": 1}, business_id="bot-B")
    post = recorder.requests[-1]
    assert str(post.url) == "http://app.test/api/engine/tools/get_lead"
    assert post.headers["authorization"] == "Bearer k"
    body = json.loads(post.content)
    assert body == {"chatbotId": "bot-A", "threadId": "sess-1", "channel": "whatsapp",
                    "verifiedPhone": "15551234567", "customerMessage": "", "args": {"x": 1}}
    assert result["content"][0]["text"] == '{"success": true}'


async def test_relayed_turn_sends_the_customer_message_with_tool_calls(
    recorder: _Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The knowledge search uses the customer's own words to find the Q&A pair
    # written for them; the model's search query is only its rewrite.
    monkeypatch.setattr(torri_app, "_turn_identity", _REAL_TURN_IDENTITY)
    torri_app.set_app_turn_identity(
        thread_id="t-9", channel="web", verified_phone="", customer_message="How much is osteopathy?"
    )
    client = TorriAppClient("bot-A", base_url="http://app.test/", api_key="k")
    await client.call_tool("search_knowledge_base", {"userQuery": "osteopathy pricing"})
    body = json.loads(recorder.requests[-1].content)
    assert body["customerMessage"] == "How much is osteopathy?"
    assert body["threadId"] == "t-9"


def test_date_note_uses_business_timezone_and_only_for_concierges():
    from datetime import UTC, datetime

    from src.domains.concierge import date_note, remember_timezone, valid_timezone

    assert valid_timezone("Asia/Kolkata") == "Asia/Kolkata"
    assert valid_timezone("Mars/Olympus") == ""
    assert valid_timezone(None) == ""
    now = datetime(2026, 12, 15, 20, 0, tzinfo=UTC)  # 01:30 next day in India
    remember_timezone("concierge-bot-tz", {"timezone": "Asia/Kolkata"})
    note = date_note("concierge-bot-tz", now)
    assert "Wednesday 16 December 2026, 01:30" in note and "Asia/Kolkata" in note
    remember_timezone("concierge-bot-utc", {})
    assert "Tuesday 15 December 2026, 20:00 (UTC)" in date_note("concierge-bot-utc", now)
    assert date_note("gym", now) is None


def test_concierge_accepts_long_instructions_up_to_the_limit():
    import pytest
    from pydantic import ValidationError

    from src.api.routes.engine import MAX_INSTRUCTIONS, ConciergeRequest

    assert len(ConciergeRequest(business_name="B", instructions="x" * 9744).instructions) == 9744
    assert len(ConciergeRequest(business_name="B", instructions="x" * MAX_INSTRUCTIONS).instructions) == MAX_INSTRUCTIONS
    with pytest.raises(ValidationError):
        ConciergeRequest(business_name="B", instructions="x" * (MAX_INSTRUCTIONS + 1))


async def test_coordinator_gets_its_own_knowledge_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    # The coordinator searches itself: a lookup through knowledge-agent cost two
    # extra model turns per business question.
    from types import SimpleNamespace

    from src.domains import generic_plugin
    from src.domains.concierge import COORDINATOR_TOOLS
    from src.domains.generic_plugin import ConfigDomainPlugin
    from src.domains.schema import DomainDef

    asked: list[list[str]] = []

    async def fake_resolve(*, domain: str, plugin_name: Any, client: Any, requested: list[str]) -> list[Any]:
        asked.append(list(requested))
        return [SimpleNamespace(name=n) for n in requested]

    monkeypatch.setattr(generic_plugin, "resolve_domain_tools", fake_resolve)
    monkeypatch.setattr(generic_plugin, "_build_subagent", lambda d, tools, **_: {"name": d.name, "tools": tools})
    definition = DomainDef(
        name="concierge-bot-x",
        mode="multi_agent",
        tools=list(COORDINATOR_TOOLS),
        subagents=concierge_subagents(booking_approval=False, commerce=False),
        common_agent_enabled=False,
    )
    plugin = ConfigDomainPlugin(definition, client=None)
    assert plugin.tools() == []  # nothing before ensure_ready
    await plugin.ensure_ready()
    assert [t.name for t in plugin.tools()] == ["search_knowledge_base", "knowledge_graph"]
    assert asked[0] == ["search_knowledge_base", "knowledge_graph"]
    # Subagents keep their own tools.
    assert [s["name"] for s in plugin.subagents()] == ["knowledge-agent", "booking-agent", "customer-agent"]

    prompt = coordinator_prompt("EPT", "")
    assert "search_knowledge_base YOURSELF before every such reply" in prompt
    assert "Do not send\n  business questions to knowledge-agent" in prompt or "business questions to knowledge-agent" in prompt


def test_coordinator_does_not_announce_lookups() -> None:
    # Text written before a tool call stays at the top of the customer's reply
    # ("Let me check the exact check-out time for you. One moment please.").
    assert "Never announce a lookup" in coordinator_prompt("Grandview", "")
