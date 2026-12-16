"""Provider-neutral chat failure classification and transcript recovery."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any, cast

import structlog

from src.agents.turn import repair_missing_tool_call_results

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from src.agents.turn import TurnContext


log = structlog.get_logger(__name__)

_MISSING_TOOL_RESULTS = re.compile(
    r"tool_call_ids? did not have response messages:\s*(?P<ids>.+)", re.IGNORECASE
)
_TOOL_TRANSCRIPT_FAILURE = re.compile(
    r"(?:tool[_ -]?calls?.*(?:must be followed|did not have response)|"
    r"function call.*function response|tool[_ -]?(?:use|result).*(?:missing|response))",
    re.IGNORECASE,
)


ASSISTANT_UNAVAILABLE = "The assistant is temporarily unavailable. Please try again."
"""Shown to the customer when a streamed turn fails for an unexpected reason."""


def friendly_terminal_failure(error: Exception) -> str:
    """Turn known graph and provider failures into useful customer language."""
    detail = str(error).casefold()
    if "configured without external tools" in detail:
        return (
            "This assistant can answer questions, but it cannot access external systems right now."
        )
    if (
        "not allowed to make that external change" in detail
        or "not available in the public agent" in detail
    ):
        return "This assistant is not currently allowed to make that type of external change."
    if "failed to resolve git reference" in detail or "git/ref/heads" in detail:
        return "I couldn't find the source branch. Choose an existing branch, then I can continue."
    if "resource not accessible" in detail or "403" in detail or "authentication" in detail:
        return (
            "I couldn't complete the GitHub change because the connected account does not have "
            "the access needed for this repository."
        )
    if "validation" in detail or "422" in detail:
        return (
            "I couldn't complete that change because some required details are missing or invalid."
        )
    if "recursion limit" in detail:
        return (
            "I stopped before making additional changes because this request was not progressing "
            "reliably. No unfinished action was treated as successful."
        )
    return (
        "I couldn't complete that request safely. No unverified change was treated as successful."
    )


def safe_tool_error(error: object) -> str:
    """Keep provider internals and credentials out of the chat timeline."""
    detail = str(error).casefold()
    if "configured without external tools" in detail:
        return "This assistant cannot access external systems right now."
    if (
        "not allowed to make that external change" in detail
        or "not available in the public agent" in detail
    ):
        return "This assistant is not enabled to make this type of external change."
    if "resource not accessible" in detail or "403" in detail:
        return (
            "GitHub accepted the connected account, but this token cannot change this repository. "
            "Check that it has Contents: read and write access."
        )
    if "failed to resolve git reference" in detail or "git/ref/heads" in detail:
        return "The selected source branch was not found."
    if "validation" in detail or "422" in detail:
        return "Some action details are missing or invalid."
    return "This action could not be completed."


def is_terminal_tool_error(error: object) -> bool:
    """Return whether further model reasoning cannot repair a tool failure."""
    detail = str(error).casefold()
    return any(
        marker in detail
        for marker in (
            "resource not accessible",
            "failed to resolve git reference",
            "git/ref/heads",
            "validation failed",
            "configured without external tools",
            "not allowed to make that external change",
            "not available in the public agent",
            " 403",
            " 404",
            " 422",
        )
    )


def _missing_tool_result_ids(error: Exception) -> set[str]:
    match = _MISSING_TOOL_RESULTS.search(str(error))
    return set(re.findall(r"call_[A-Za-z0-9_-]+", match.group("ids"))) if match else set()


async def _recover_rejected_tool_transcript(agent: Any, ctx: TurnContext, error: Exception) -> bool:
    tool_call_ids = _missing_tool_result_ids(error)
    if not tool_call_ids and not _TOOL_TRANSCRIPT_FAILURE.search(str(error)):
        return False
    repaired = await repair_missing_tool_call_results(
        agent, invoke_config=ctx.invoke_config, tool_call_ids=tool_call_ids or None
    )
    if repaired:
        log.warning(
            "chat_transcript_repaired",
            session_id=ctx.session_id,
            repaired_tool_call_ids=sorted(tool_call_ids),
            provider_reported_ids=bool(tool_call_ids),
        )
    return repaired


async def invoke_with_transcript_recovery(agent: Any, ctx: TurnContext) -> dict[str, Any]:
    """Retry once after safely closing a provider-rejected tool transcript."""
    try:
        return cast("dict[str, Any]", await agent.ainvoke(ctx.turn_input, config=ctx.invoke_config))
    except Exception as exc:
        if not await _recover_rejected_tool_transcript(agent, ctx, exc):
            raise
        return cast("dict[str, Any]", await agent.ainvoke(ctx.turn_input, config=ctx.invoke_config))


async def stream_events_with_transcript_recovery(
    agent: Any, ctx: TurnContext
) -> AsyncIterator[dict[str, Any]]:
    """Recover before visible output only, so retrying cannot duplicate text."""
    from src.agents.content import display_text

    visible_text = False
    try:
        async for event in agent.astream_events(
            ctx.turn_input, config=ctx.invoke_config, version="v2"
        ):
            if event.get("event") == "on_chat_model_stream":
                chunk = event.get("data", {}).get("chunk")
                visible_text = visible_text or bool(display_text(getattr(chunk, "content", "")))
            yield event
        return
    except Exception as exc:
        if visible_text or not await _recover_rejected_tool_transcript(agent, ctx, exc):
            raise
    async for event in agent.astream_events(ctx.turn_input, config=ctx.invoke_config, version="v2"):
        yield event
