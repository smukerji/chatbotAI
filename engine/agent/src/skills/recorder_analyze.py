"""Turn a short screen-recording sample into a DomainSkill draft.

Inspired by Microsoft skill-recorder's Record → Analyze → Create loop, but
uses the harness LLM (not Copilot CLI) and emits DomainSkill fields rather
than SKILL.md / automations.
"""

from __future__ import annotations

import json
import re
from typing import Any

import structlog
from langchain_core.messages import HumanMessage, SystemMessage

from src.core.llm import get_chat_model
from src.schemas.domain_config import (
    SkillAnalyzeRecordingRequest,
    SkillAnalyzeRecordingResponse,
)

log = structlog.get_logger(__name__)

MAX_FRAMES = 24
# ~250KB raw base64 ≈ ~187KB binary JPEG
MAX_FRAME_BASE64_CHARS = 350_000
MAX_NOTES_CHARS = 8000

_SYSTEM_PROMPT = """\
You are a skill author for an AI agent harness. Given sampled screen frames \
and optional operator notes from one demonstrated workflow, reconstruct:

1. One clear overall intent (what the human was trying to accomplish).
2. An ordered list of logical steps (not pixel clicks or coordinates).
3. A reusable skill the agent can follow later.

Prefer procedures that use tools, APIs, structured data, and clear decision \
rules over brittle UI click-replay. Generalize from the single example \
(e.g. "submit this form" → "submit similar forms with the same fields").

Respond with ONLY a JSON object (no markdown fences) matching this schema:
{
  "intent": "string",
  "steps": ["string", "..."],
  "name": "short skill title, <= 80 chars",
  "description": "one-sentence summary",
  "instructions": "markdown playbook with Goal, Inputs, Steps, Preferred tools, Edge cases"
}

Do not invent secrets, credentials, or PHI. If the recording is unclear, \
say so in description and keep steps conservative.
"""


class RecordingAnalyzeError(ValueError):
    """Raised when the recording cannot be analyzed (validation or LLM parse)."""


def validate_recording_payload(request: SkillAnalyzeRecordingRequest) -> None:
    if not request.frames and not (request.notes or "").strip():
        raise RecordingAnalyzeError(
            "Provide at least one screen frame or notes describing the workflow."
        )
    if len(request.frames) > MAX_FRAMES:
        raise RecordingAnalyzeError(f"At most {MAX_FRAMES} frames are allowed.")
    for i, frame in enumerate(request.frames):
        raw = frame.image_base64.strip()
        if raw.startswith("data:") and "," in raw:
            # Allow data URLs; strip to pure base64 for size check / normalize later
            raw = raw.split(",", 1)[1]
        if len(raw) > MAX_FRAME_BASE64_CHARS:
            raise RecordingAnalyzeError(
                f"Frame {i} is too large (max ~250KB JPEG encoded as base64)."
            )
    if len(request.notes or "") > MAX_NOTES_CHARS:
        raise RecordingAnalyzeError(f"Notes must be at most {MAX_NOTES_CHARS} characters.")


def _normalize_b64(image_base64: str) -> str:
    raw = image_base64.strip()
    if raw.startswith("data:") and "," in raw:
        return raw.split(",", 1)[1]
    return raw


def _data_url(image_base64: str) -> str:
    b64 = _normalize_b64(image_base64)
    return f"data:image/jpeg;base64,{b64}"


def build_human_content(request: SkillAnalyzeRecordingRequest) -> list[str | dict[str, Any]]:
    """Multimodal HumanMessage content blocks for LangChain chat models."""
    parts: list[str | dict[str, Any]] = []
    meta_lines = [
        "Analyze this operator demonstration and draft a reusable agent skill.",
    ]
    if request.title_hint.strip():
        meta_lines.append(f"Title hint: {request.title_hint.strip()}")
    if request.duration_ms is not None:
        meta_lines.append(f"Recording duration: {request.duration_ms} ms")
    if request.notes.strip():
        meta_lines.append(f"Operator notes:\n{request.notes.strip()}")
    if request.frames:
        meta_lines.append(
            f"Below are {len(request.frames)} sampled JPEG frames in time order "
            "(t_ms is milliseconds from start)."
        )
    else:
        meta_lines.append("No frames were provided; rely on operator notes only.")

    parts.append({"type": "text", "text": "\n\n".join(meta_lines)})

    for frame in request.frames:
        parts.append({"type": "text", "text": f"Frame at t_ms={frame.t_ms}:"})
        parts.append(
            {
                "type": "image_url",
                "image_url": {"url": _data_url(frame.image_base64)},
            }
        )
    return parts


def _extract_json_object(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", cleaned)
    if fence:
        cleaned = fence.group(1).strip()
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start < 0 or end <= start:
            raise RecordingAnalyzeError("Model response was not valid JSON.") from None
        try:
            data = json.loads(cleaned[start : end + 1])
        except json.JSONDecodeError as exc:
            raise RecordingAnalyzeError("Model response was not valid JSON.") from exc
    if not isinstance(data, dict):
        raise RecordingAnalyzeError("Model response JSON must be an object.")
    return data


def parse_analyze_response(text: str) -> SkillAnalyzeRecordingResponse:
    data = _extract_json_object(text)
    steps_raw = data.get("steps") or []
    if not isinstance(steps_raw, list):
        raise RecordingAnalyzeError("Model response 'steps' must be a list.")
    steps = [str(s).strip() for s in steps_raw if str(s).strip()]
    name = str(data.get("name") or "").strip() or "Recorded skill"
    description = str(data.get("description") or "").strip()
    intent = str(data.get("intent") or "").strip() or description or name
    instructions = str(data.get("instructions") or "").strip()
    if not instructions and steps:
        instructions = "## Steps\n\n" + "\n".join(f"{i}. {s}" for i, s in enumerate(steps, 1))
    if not instructions:
        raise RecordingAnalyzeError("Model response missing skill instructions.")
    return SkillAnalyzeRecordingResponse(
        intent=intent[:2000],
        steps=steps[:40],
        name=name[:200],
        description=description[:2000],
        instructions=instructions[:20000],
    )


async def analyze_recording(
    request: SkillAnalyzeRecordingRequest,
) -> SkillAnalyzeRecordingResponse:
    validate_recording_payload(request)
    model = get_chat_model(temperature=0.2, timeout=120.0)
    messages = [
        SystemMessage(content=_SYSTEM_PROMPT),
        HumanMessage(content=build_human_content(request)),
    ]
    try:
        result = await model.ainvoke(messages)
    except Exception as exc:
        log.warning("skill_recorder_analyze_llm_failed", error=str(exc))
        raise RecordingAnalyzeError(
            "Could not analyze the recording with the configured LLM. "
            "Check LLM API keys and try again."
        ) from exc

    content = result.content
    if isinstance(content, list):
        # Some multimodal models return content blocks
        text_parts = []
        for block in content:
            if isinstance(block, str):
                text_parts.append(block)
            elif isinstance(block, dict) and block.get("type") == "text":
                text_parts.append(str(block.get("text") or ""))
            else:
                text = getattr(block, "text", None)
                if text:
                    text_parts.append(str(text))
        content = "\n".join(text_parts)
    if not isinstance(content, str) or not content.strip():
        raise RecordingAnalyzeError("Model returned an empty response.")
    return parse_analyze_response(content)
