"""Stateful translation from LangGraph events to safe UI events."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import structlog
from langchain_core.messages import AIMessageChunk
from langgraph.errors import GraphInterrupt

from src.agents.content import display_text
from src.api.chat.errors import is_terminal_tool_error, safe_tool_error
from src.api.chat.sse import sse_line
from src.schemas.sse_events import PlanEvent, ThinkingEvent, ToolCallEvent, ToolResultEvent

log = structlog.get_logger(__name__)

COORDINATOR = "coordinator"


def tool_output_text(output: Any) -> str:
    """The text a tool actually returned. LangGraph hands back a ToolMessage
    (whose str() is a repr), and connector tools wrap their result in an MCP
    {"content": [{"type": "text", "text": ...}]} envelope — unwrap both so the
    timeline stores e.g. a booking's own JSON, not Python reprs."""
    content = getattr(output, "content", output)
    if isinstance(content, list):  # LangChain content blocks
        content = "".join(
            b.get("text", "") if isinstance(b, dict) else str(b) for b in content
        )
    text = content if isinstance(content, str) else str(content)
    try:
        envelope = json.loads(text)
    except ValueError:
        return text
    if isinstance(envelope, dict) and isinstance(envelope.get("content"), list):
        parts = [b.get("text", "") for b in envelope["content"] if isinstance(b, dict)]
        if parts:
            return "".join(parts)
    return text


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds")


# Reply text a lead-model call holds back before streaming it: long enough to
# hold a "let me check" preamble, short enough not to delay a real answer much.
HOLD_CHARS = 240


def is_root_model_event(event: dict[str, Any]) -> bool:
    """Keep only the lead agent's own model calls in the user-facing reply stream.

    The lead agent answers from its ``model`` node (langchain's create_agent,
    which create_deep_agent builds on). Model calls anywhere else are excluded:
    delegated specialists (nested namespaces), a tool that calls a model itself
    (``tools:...``) and middleware such as history summarisation."""
    namespace = (event.get("metadata") or {}).get("langgraph_checkpoint_ns")
    if not isinstance(namespace, str) or not namespace:
        return True
    segments = [segment for segment in namespace.split("|") if segment]
    return len(segments) == 1 and segments[0].startswith("model:")


@dataclass
class StreamTurnState:
    plan: dict[str, Any] | None
    active_plan_step: int = 0
    tool_calls: dict[str, dict[str, Any]] = field(default_factory=dict)
    thinking: dict[str, dict[str, Any]] = field(default_factory=dict)
    partial_reply_parts: list[str] = field(default_factory=list)
    # Reply text held back per lead-model call until it is known not to be a
    # preamble to a tool call (see _model_text).
    _held: dict[str, list[str]] = field(default_factory=dict)
    _released: set[str] = field(default_factory=set)
    terminal_tool_error: object | None = None
    domain: str = ""
    session_id: str = ""
    _started_mono: dict[str, float] = field(default_factory=dict)

    # --- step timeline -------------------------------------------------------
    # Every tool call and specialist delegation is a timestamped step that
    # records which agent ran it (coordinator or a named specialist). The same
    # records are persisted on the agent's ChatMessage and emitted as one
    # structured `agent_step` log line each, for demos and debugging.

    def _agent_for(self, event: dict[str, Any]) -> str:
        for parent in reversed(event.get("parent_ids") or []):
            step = self.thinking.get(parent)
            if step is not None:
                return str(step.get("subagentName") or COORDINATOR)
        return COORDINATOR

    def _begin(self, run_id: str) -> dict[str, Any]:
        self._started_mono[run_id] = time.monotonic()
        return {"startedAt": _now_iso()}

    def _end(self, run_id: str) -> dict[str, Any]:
        started = self._started_mono.pop(run_id, None)
        ms = int((time.monotonic() - started) * 1000) if started is not None else None
        return {"endedAt": _now_iso(), "ms": ms}

    def _log_step(self, phase: str, step: dict[str, Any]) -> None:
        log.info(
            "agent_step",
            phase=phase,
            domain=self.domain,
            session_id=self.session_id,
            agent=step.get("agent") or step.get("subagentName"),
            tool=step.get("toolName") or "task",
            status=step.get("status"),
            ms=step.get("ms"),
        )

    def mark_awaiting_approval(self, action_requests: list[dict[str, Any]]) -> None:
        """A turn paused on an approval interrupt: its gated calls are waiting
        for the owner, not running or failed. The approval middleware pauses
        *before* a gated tool starts, so each request without a started call
        gets its own pending step (attributed to the specialist that asked)."""
        open_delegations = [s for s in self.thinking.values() if s.get("status") == "thinking"]
        asking = str(open_delegations[-1].get("subagentName")) if open_delegations else COORDINATOR
        for step in open_delegations:
            step.update(status="awaiting_approval", **self._end(str(step["id"])))
        for index, request in enumerate(action_requests):
            name = str(request.get("name") or "?")
            running = next(
                (
                    s
                    for s in self.tool_calls.values()
                    if s.get("status") == "running" and s.get("toolName") == name
                ),
                None,
            )
            if running is not None:
                running.update(status="awaiting_approval", **self._end(str(running["id"])))
                self._log_step("awaiting_approval", running)
                continue
            step = {
                "id": f"approval-{index}-{name}",
                "toolName": name,
                "inputArgs": request.get("args") or {},
                "status": "awaiting_approval",
                "agent": asking,
                "startedAt": _now_iso(),
                "ms": None,
            }
            self.tool_calls[step["id"]] = step
            self._log_step("awaiting_approval", step)

    @property
    def partial_reply(self) -> str:
        return "".join(self.partial_reply_parts)

    def _update_plan(
        self, status: str, *, tool_call_id: str | None = None, detail: str | None = None
    ) -> None:
        if self.plan is None:
            return
        steps = self.plan.get("steps", [])
        if not steps:
            return
        if status == "started":
            while (
                self.active_plan_step < len(steps)
                and steps[self.active_plan_step].get("status") == "completed"
            ):
                self.active_plan_step += 1
            if self.active_plan_step < len(steps):
                steps[self.active_plan_step]["status"] = "running"
        elif self.active_plan_step < len(steps):
            step = steps[self.active_plan_step]
            step["status"] = status
            if tool_call_id:
                step.setdefault("toolCallIds", []).append(tool_call_id)
            if detail:
                step["detail"] = detail
            if status in {"completed", "failed", "blocked"}:
                self.active_plan_step += 1
        self.plan["status"] = (
            "completed"
            if status == "completed" and self.active_plan_step >= len(steps)
            else "running"
        )

    def start_plan(self) -> list[str]:
        if self.plan is None:
            return []
        self.plan["status"] = "running"
        self._update_plan("started")
        return [sse_line(PlanEvent(plan=self.plan))]

    def consume(self, event: dict[str, Any]) -> list[str]:
        kind = event.get("event")
        if kind == "on_chat_model_stream" and is_root_model_event(event):
            chunk = event.get("data", {}).get("chunk")
            return self._model_text(str(event.get("run_id", "")), chunk)
        if kind == "on_chat_model_end" and is_root_model_event(event):
            run_id = str(event.get("run_id", ""))
            held = self._held.pop(run_id, [])
            self._released.discard(run_id)
            output = event.get("data", {}).get("output")
            if held and not getattr(output, "tool_calls", None):
                return self._emit("".join(held))
            return []
        if kind == "on_tool_start":
            return self._tool_started(event)
        if kind == "on_tool_end":
            return self._tool_finished(event)
        if kind == "on_tool_error":
            return self._tool_failed(event)
        return []

    def _model_text(self, run_id: str, chunk: object) -> list[str]:
        """Stream the lead model's reply, minus what it says before a tool call.

        Text a model call writes before calling a tool ("Let me check that
        for you. One moment please.") would stay at the top of the customer's
        reply. So each call's first HOLD_CHARS are held: once the call starts a
        tool call they are dropped, once it passes HOLD_CHARS (a real answer)
        or ends without one they are sent."""
        if not isinstance(chunk, AIMessageChunk):
            return []
        if chunk.tool_call_chunks and run_id not in self._released:
            self._held.pop(run_id, None)
            return []
        text = display_text(chunk.content)
        if not text:
            return []
        if run_id in self._released:
            return self._emit(str(text))
        held = self._held.setdefault(run_id, [])
        held.append(str(text))
        if sum(len(t) for t in held) < HOLD_CHARS:
            return []
        self._released.add(run_id)
        return self._emit("".join(self._held.pop(run_id)))

    def _emit(self, text: str) -> list[str]:
        from src.schemas.sse_events import TokenEvent

        self.partial_reply_parts.append(text)
        return [sse_line(TokenEvent(text=text))]

    def _tool_started(self, event: dict[str, Any]) -> list[str]:
        run_id, name = event.get("run_id", "?"), event.get("name", "?")
        args = event.get("data", {}).get("input", {}) or {}
        self.tool_calls[run_id] = {
            "id": run_id,
            "toolName": name,
            "inputArgs": args,
            "status": "running",
            "agent": self._agent_for(event),
            **self._begin(run_id),
        }
        self._update_plan("running", tool_call_id=run_id)
        events = [sse_line(PlanEvent(plan=self.plan))] if self.plan is not None else []
        if name == "task":
            self.thinking[run_id] = {
                "id": run_id,
                "subagentName": str(args.get("subagent_type", "?")),
                "thoughtText": str(args.get("description", "")),
                "status": "thinking",
                "agent": self.tool_calls[run_id]["agent"],
                "startedAt": self.tool_calls[run_id]["startedAt"],
            }
            self._log_step("delegate", self.thinking[run_id])
            events.append(
                sse_line(
                    ThinkingEvent(
                        subagent_name=str(args.get("subagent_type", "?")),
                        text=str(args.get("description", "")),
                        status="running",
                    )
                )
            )
            return events
        self._log_step("tool_start", self.tool_calls[run_id])
        events.append(sse_line(ToolCallEvent(id=run_id, name=name, args=args)))
        return events

    def _tool_finished(self, event: dict[str, Any]) -> list[str]:
        run_id, name = event.get("run_id", "?"), event.get("name", "?")
        output = event.get("data", {}).get("output")
        if name == "task":
            args = self.tool_calls.pop(run_id, {}).get("inputArgs", {})
            if run_id in self.thinking:
                self.thinking[run_id].update(status="complete", **self._end(run_id))
                self._log_step("delegate_done", self.thinking[run_id])
            return [
                sse_line(
                    ThinkingEvent(
                        subagent_name=str(args.get("subagent_type", "?")),
                        text=str(args.get("description", "")),
                        status="complete",
                    )
                )
            ]
        if run_id in self.tool_calls:
            self.tool_calls[run_id].update(
                status="success", outputResult=tool_output_text(output), **self._end(run_id)
            )
            self._log_step("tool_done", self.tool_calls[run_id])
        self._update_plan("completed", tool_call_id=run_id)
        events = [sse_line(PlanEvent(plan=self.plan))] if self.plan is not None else []
        events.append(sse_line(ToolResultEvent(id=run_id, status="success", output=tool_output_text(output))))
        return events

    def _tool_failed(self, event: dict[str, Any]) -> list[str]:
        error, run_id = event.get("data", {}).get("error"), event.get("run_id", "?")
        if isinstance(error, GraphInterrupt) or "interrupt(value=" in str(error).casefold():
            return []
        message = safe_tool_error(error)
        if run_id in self.tool_calls:
            self.tool_calls[run_id].update(status="failed", errorMessage=message, **self._end(run_id))
            self._log_step("tool_failed", self.tool_calls[run_id])
        self._update_plan("failed", tool_call_id=run_id, detail=message)
        if is_terminal_tool_error(error):
            self.terminal_tool_error = error
        events = [sse_line(PlanEvent(plan=self.plan))] if self.plan is not None else []
        events.append(sse_line(ToolResultEvent(id=run_id, status="failed", error=message)))
        return events

    def finish_plan(self) -> list[str]:
        if self.plan is None:
            return []
        for step in self.plan.get("steps", []):
            if step.get("status") in {"pending", "running"}:
                step["status"] = "completed"
        self.plan["status"] = "completed"
        return [sse_line(PlanEvent(plan=self.plan))]

    def await_approval(self) -> list[str]:
        self._update_plan("awaiting_approval")
        if self.plan is None:
            return []
        self.plan["status"] = "awaiting_approval"
        return [sse_line(PlanEvent(plan=self.plan))]

    def fail_plan(self) -> None:
        if self.plan is not None:
            self.plan["status"] = "failed"
