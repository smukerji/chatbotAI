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
                    "verifiedPhone": "15551234567", "args": {"x": 1}}
    assert result["content"][0]["text"] == '{"success": true}'
