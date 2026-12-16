"""Step timeline: specialist attribution, timing, approval wait, ordering."""

from __future__ import annotations

from src.agents.timeline import build_timeline
from src.api.chat.stream_state import StreamTurnState


def _start(run_id: str, name: str, args: dict, parents: list[str]) -> dict:
    return {"event": "on_tool_start", "run_id": run_id, "name": name,
            "data": {"input": args}, "parent_ids": parents}


def _end(run_id: str, name: str, output: str, parents: list[str]) -> dict:
    return {"event": "on_tool_end", "run_id": run_id, "name": name,
            "data": {"output": output}, "parent_ids": parents}


def test_tools_attributed_to_specialist_and_timed() -> None:
    state = StreamTurnState(plan=None, domain="d", session_id="s")
    state.consume(_start("t1", "task", {"subagent_type": "customer-agent", "description": "save Sam"}, ["root"]))
    state.consume(_start("c1", "save_lead", {"name": "Sam"}, ["root", "t1", "sub"]))
    state.consume(_end("c1", "save_lead", '{"success": true}', ["root", "t1", "sub"]))
    state.consume(_end("t1", "task", "saved", ["root"]))

    call = state.tool_calls["c1"]
    assert call["agent"] == "customer-agent"
    assert call["status"] == "success" and call["ms"] is not None and call["startedAt"]
    step = state.thinking["t1"]
    assert step["agent"] == "coordinator" and step["status"] == "complete"

    timeline = build_timeline(list(state.thinking.values()), list(state.tool_calls.values()))
    assert [s["kind"] for s in timeline] == ["delegate", "tool"]
    assert timeline[0]["specialist"] == "customer-agent" and timeline[0]["status"] == "done"
    assert timeline[1]["tool"] == "save_lead" and timeline[1]["agent"] == "customer-agent"


def test_gated_call_marked_awaiting_approval() -> None:
    state = StreamTurnState(plan=None)
    state.consume(_start("t1", "task", {"subagent_type": "booking-agent", "description": "book"}, []))
    state.consume(_start("b1", "create_booking", {"dateTime": "2026-12-10T18:00:00"}, ["t1"]))
    state.mark_awaiting_approval([{"name": "create_booking", "args": {}}])
    assert state.tool_calls["b1"]["status"] == "awaiting_approval"
    assert state.thinking["t1"]["status"] == "awaiting_approval"
    timeline = build_timeline(list(state.thinking.values()), list(state.tool_calls.values()))
    assert {s["status"] for s in timeline} == {"awaiting_approval"}


def test_scratch_tools_hidden_and_outputs_clipped() -> None:
    timeline = build_timeline(
        [],
        [
            {"toolName": "write_todos", "status": "success", "startedAt": "1"},
            {"toolName": "search_knowledge_base", "status": "success", "outputResult": "x" * 9000,
             "startedAt": "2"},
        ],
    )
    assert [s["tool"] for s in timeline] == ["search_knowledge_base"]
    assert len(timeline[0]["output"]) == 4000


def test_pending_step_added_when_interrupt_precedes_tool_start() -> None:
    state = StreamTurnState(plan=None)
    state.consume(_start("t1", "task", {"subagent_type": "booking-agent", "description": "book"}, []))
    state.mark_awaiting_approval([{"name": "create_booking", "args": {"dateTime": "2026-12-11T07:00:00"}}])
    timeline = build_timeline(list(state.thinking.values()), list(state.tool_calls.values()))
    pending = [s for s in timeline if s["kind"] == "tool"]
    assert pending == [pending[0]] and pending[0]["tool"] == "create_booking"
    assert pending[0]["agent"] == "booking-agent" and pending[0]["status"] == "awaiting_approval"
    assert pending[0]["input"] == {"dateTime": "2026-12-11T07:00:00"}


def test_tool_output_unwrapped_from_message_and_envelope() -> None:
    from langchain_core.messages import ToolMessage

    from src.api.chat.stream_state import tool_output_text

    inner = '{"success":true,"bookingId":"BK-1","verifiedOk":true}'
    wrapped = ToolMessage(
        content='{"content": [{"type": "text", "text": ' + __import__("json").dumps(inner) + "}]}",
        tool_call_id="x",
    )
    assert tool_output_text(wrapped) == inner
    assert tool_output_text("plain text") == "plain text"
