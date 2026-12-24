"""Small, user-facing execution plans for tool-using chat turns.

Plans are operational summaries, not hidden reasoning traces. They make a
multi-step run observable without exposing chain-of-thought or creating a
second agent graph that could drift from the actual execution.
"""

from __future__ import annotations

import re
from typing import Any
from uuid import uuid4

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, Field

from src.core.llm import get_chat_model

_MUTATION = re.compile(
    r"\b(create|update|write|delete|remove|merge|publish|send|submit|approve)\b", re.I
)
_MULTI_STEP = re.compile(
    r"(?:\b(?:then|after that|and then)\b|(?:^|\n)\s*\d+[.)]|\b(?:first|second|third)\b)", re.I
)
_LEADING_STEP_NUMBER = re.compile(r"^\s*(?:step\s*)?\d+\s*[.):\-]\s*", re.I)
_GENERIC_PLAN_MARKERS = (
    "main task or goal",
    "meaningful example",
    "existing example",
    "new example",
    "brainstorm and develop",
    "review the chosen or created example",
)
_IGNORED_TERMS = {
    "about",
    "after",
    "again",
    "branch",
    "change",
    "create",
    "could",
    "from",
    "have",
    "into",
    "make",
    "meaningful",
    "need",
    "that",
    "then",
    "this",
    "what",
    "with",
    "would",
}


class PlannedSteps(BaseModel):
    steps: list[str] = Field(min_length=1, max_length=6)


def requires_execution_plan(message: str) -> bool:
    """Avoid an extra model call for ordinary conversational/read-only asks."""
    return bool(_MUTATION.search(message) or _MULTI_STEP.search(message))


def _fallback_steps(message: str) -> list[str]:
    normalized = " ".join(message.split())
    fragments = [
        part.strip(" .")
        for part in re.split(r"(?:\n\s*\d+[.)]|\bthen\b|\band then\b)", normalized, flags=re.I)
        if part.strip()
    ]
    if len(fragments) > 1:
        return [fragment[:120] for fragment in fragments[:6]]
    if _MUTATION.search(message):
        return [
            "Review the requested change",
            "Prepare the required details",
            "Request approval before making the change",
            "Confirm the result",
        ]
    return ["Gather the required information", "Review the findings", "Share the result"]


def _clean_step(label: str) -> str:
    return _LEADING_STEP_NUMBER.sub("", " ".join(label.split())).strip(" .")


def _request_terms(message: str) -> set[str]:
    return {
        term.casefold()
        for term in re.findall(r"[a-zA-Z][a-zA-Z0-9_-]{3,}", message)
        if term.casefold() not in _IGNORED_TERMS
    }


def _usable_steps(message: str, steps: list[str]) -> list[str]:
    """Keep only plans grounded in the request, never canned planner filler."""
    cleaned = [_clean_step(step) for step in steps if _clean_step(step)]
    if not cleaned or any(
        marker in " ".join(cleaned).casefold() for marker in _GENERIC_PLAN_MARKERS
    ):
        return []
    request_terms = _request_terms(message)
    if request_terms:
        plan_terms = _request_terms(" ".join(cleaned))
        # Approval/verification steps can be generic, but a valid plan still
        # needs at least one observable step anchored in what the user asked.
        if not request_terms.intersection(plan_terms):
            return []
    return cleaned[:6]


async def create_execution_plan(
    message: str,
    *,
    provider: str | None,
    model_name: str | None,
    temperature: float | None = 0,
) -> dict[str, Any] | None:
    if not requires_execution_plan(message):
        return None

    fallback = _fallback_steps(message)
    try:
        planner = get_chat_model(provider, model_name, temperature=temperature, max_tokens=280)
        structured = planner.with_structured_output(PlannedSteps)
        response = await structured.ainvoke(
            [
                SystemMessage(
                    content=(
                        "Create a concise execution outline for the user. This is not private reasoning. "
                        "Return 2 to 6 short, observable steps grounded only in the user's request. "
                        "Do not invent examples, alternative scenarios, or decision trees. Do not number steps. "
                        "Include approval before any external change."
                    )
                ),
                HumanMessage(content=message),
            ]
        )
        steps = response.steps if isinstance(response, PlannedSteps) else fallback
    except Exception:
        # Planning improves visibility but must never make a usable agent
        # unavailable because a model/provider does not support structured output.
        steps = fallback

    steps = _usable_steps(message, steps)
    if not steps:
        # A missing plan is far better than a misleading generic one. The
        # agent itself continues normally and still emits safe tool/approval
        # events; only the optional user-facing outline is omitted.
        return None

    return {
        "id": str(uuid4()),
        "status": "created",
        "steps": [
            {
                "id": f"step-{index + 1}",
                "label": step.strip()[:160],
                "status": "pending",
                "toolCallIds": [],
            }
            for index, step in enumerate(steps[:6])
            if step.strip()
        ],
    }
