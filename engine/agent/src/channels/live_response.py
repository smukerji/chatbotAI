"""Channel-only presentation for a streamed published-domain turn."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from time import monotonic
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from fastapi.responses import StreamingResponse

    from src.channels.providers import ChannelProviderAdapter, LiveProgress, LiveReply


_UPDATE_INTERVAL_SECONDS = 1.0
_TYPING_INTERVAL_SECONDS = 4.0
_MAX_VISIBLE_PLAN_STEPS = 4


@dataclass
class StreamResult:
    reply: str = ""
    interrupt: list[dict[str, Any]] = field(default_factory=list)
    error: str = ""
    paused: bool = False


class LiveResponsePresenter:
    """Render safe execution updates without modifying the web SSE contract."""

    def __init__(self, provider: ChannelProviderAdapter, token: str, chat_id: str) -> None:
        self._provider = provider
        self._token = token
        self._chat_id = chat_id
        self._progress: LiveProgress | None = None
        self._reply: LiveReply | None = None
        self._text = ""
        self._plan: dict[str, Any] = {}
        self._last_progress_update = 0.0
        self._last_reply_update = 0.0
        self._last_typing = 0.0

    @property
    def message_id(self) -> str:
        return self._reply.message_id if self._reply and self._reply.message_id else ""

    @property
    def progress_message_id(self) -> str:
        return self._progress.message_id if self._progress else ""

    @property
    def reply_message_id(self) -> str:
        return self.message_id

    async def start(self) -> None:
        await self._provider.send_typing(self._token, self._chat_id)
        self._last_typing = monotonic()
        self._progress = await self._provider.start_live_progress(
            self._token, self._chat_id, "Working on your request…"
        )
        self._reply = await self._provider.start_live_reply(
            self._token, self._chat_id, "Preparing your answer…"
        )

    async def consume(self, response: StreamingResponse) -> StreamResult:
        result = StreamResult()
        decoder = _SseDecoder()
        async for raw in response.body_iterator:
            for event, payload in decoder.feed(_as_text(raw)):
                await self._handle_event(event, payload, result)
        for event, payload in decoder.finish():
            await self._handle_event(event, payload, result)
        if self._text:
            result.reply = self._text
        return result

    async def finalize(self, text: str) -> str:
        if self._reply is None:
            return await self._provider.send_message(self._token, self._chat_id, text)
        return await self._provider.finalize_live_reply(
            self._token, self._chat_id, self._reply, text
        )

    async def complete_progress(self) -> str:
        text = _completed_progress_text(self._plan)
        await self._finalize_progress(text)
        return text

    async def fail_progress(self) -> str:
        text = "A step needs attention"
        await self._finalize_progress(text)
        return text

    async def await_approval(self) -> str:
        text = "Approval required · review the change below"
        await self._finalize_progress(text)
        return text

    async def replace_with_approval(self, text: str, buttons: list[list[dict[str, str]]]) -> str:
        if self._reply is None:
            return await self._provider.send_message(
                self._token, self._chat_id, text, buttons=buttons
            )
        return await self._provider.replace_with_approval(
            self._token, self._chat_id, self._reply, text, buttons
        )

    async def cancel(self) -> None:
        if self._reply is not None:
            await self._provider.cancel_live_reply(self._token, self._chat_id, self._reply)
        if self._progress is not None:
            await self._provider.cancel_live_progress(
                self._token,
                self._chat_id,
                self._progress,
                "Cancelled · you can send a new message.",
            )

    async def _handle_event(
        self, event: str, payload: dict[str, Any], result: StreamResult
    ) -> None:
        if event == "token":
            self._text += str(payload.get("text") or "")
            await self._update_text_if_due()
        elif event == "plan":
            plan = payload.get("plan")
            if isinstance(plan, dict):
                self._plan = plan
                await self._update_progress_if_due(force=not bool(self._last_progress_update))
        elif event == "interrupt":
            result.interrupt = list(payload.get("action_requests") or [])
        elif event == "done":
            result.reply = str(payload.get("reply") or "")
        elif event == "error":
            result.error = str(
                payload.get("message") or "The assistant could not finish that request."
            )
        elif event == "paused":
            result.paused = True
            result.reply = str(payload.get("reply_so_far") or self._text)
        await self._send_typing_if_due()

    async def _update_text_if_due(self) -> None:
        if self._reply is None or monotonic() - self._last_reply_update < _UPDATE_INTERVAL_SECONDS:
            return
        await self._provider.update_live_reply(self._token, self._chat_id, self._reply, self._text)
        self._last_reply_update = monotonic()

    async def _update_progress_if_due(self, *, force: bool = False) -> None:
        if self._progress is None or (
            not force and monotonic() - self._last_progress_update < _UPDATE_INTERVAL_SECONDS
        ):
            return
        await self._provider.update_live_progress(
            self._token, self._chat_id, self._progress, _working_progress_text(self._plan)
        )
        self._last_progress_update = monotonic()

    async def _finalize_progress(self, text: str) -> None:
        if self._progress is not None:
            await self._provider.finalize_live_progress(
                self._token, self._chat_id, self._progress, text
            )

    async def _send_typing_if_due(self) -> None:
        if monotonic() - self._last_typing >= _TYPING_INTERVAL_SECONDS:
            await self._provider.send_typing(self._token, self._chat_id)
            self._last_typing = monotonic()


class _SseDecoder:
    """Small tolerant SSE decoder for split, CRLF, and multiline frames."""

    def __init__(self) -> None:
        self._buffer = ""

    def feed(self, chunk: str) -> list[tuple[str, dict[str, Any]]]:
        self._buffer += chunk.replace("\r\n", "\n")
        frames = self._buffer.split("\n\n")
        self._buffer = frames.pop()
        return _parse_frames(frames)

    def finish(self) -> list[tuple[str, dict[str, Any]]]:
        frames = _parse_frames([self._buffer])
        self._buffer = ""
        return frames


def _parse_frames(frames: list[str]) -> list[tuple[str, dict[str, Any]]]:
    parsed: list[tuple[str, dict[str, Any]]] = []
    for frame in frames:
        event = ""
        data: list[str] = []
        for line in frame.splitlines():
            if line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
        if event and data:
            try:
                payload = json.loads("\n".join(data))
            except json.JSONDecodeError:
                continue
            if isinstance(payload, dict):
                parsed.append((event, payload))
    return parsed


def _as_text(raw: Any) -> str:
    if isinstance(raw, memoryview):
        raw = raw.tobytes()
    return raw.decode() if isinstance(raw, bytes) else str(raw)


def _working_progress_text(plan: dict[str, Any]) -> str:
    lines = ["Working on your request…"]
    steps = _safe_plan_steps(plan)
    if steps:
        lines.extend(
            [
                "",
                *(
                    _render_plan_step(index, label, status)
                    for index, (label, status) in enumerate(steps, start=1)
                ),
            ]
        )
    return "\n".join(lines)


def _completed_progress_text(plan: dict[str, Any]) -> str:
    steps = _safe_plan_steps(plan)
    completed = sum(status == "completed" for _, status in steps)
    if not steps:
        return "Completed"
    return f"Completed · {completed or len(steps)} step{'s' if len(steps) != 1 else ''}"


def _safe_plan_steps(plan: dict[str, Any]) -> list[tuple[str, str]]:
    raw_steps = plan.get("steps")
    if not isinstance(raw_steps, list):
        return []
    steps: list[tuple[str, str]] = []
    for index, step in enumerate(raw_steps[:_MAX_VISIBLE_PLAN_STEPS], start=1):
        if not isinstance(step, dict):
            continue
        label = _safe_plan_label(step.get("label"), index)
        status = str(step.get("status") or "pending")
        steps.append((label, status))
    return steps


def _safe_plan_label(value: Any, index: int) -> str:
    label = re.sub(r"\s+", " ", str(value or "")).strip()
    label = re.sub(r"^\d+[.)]\s*", "", label)
    label = label.replace("`", "").replace("_", " ")
    return label[:96].rstrip() or f"Step {index}"


def _render_plan_step(index: int, label: str, status: str) -> str:
    marker = {
        "completed": "✓",
        "running": "•",
        "awaiting_approval": "!",
        "failed": "!",
        "blocked": "!",
    }.get(status, "○")
    return f"{marker} {index}. {label}"
