"""Built-in predefined tool set for the vanilla harness.

These tools require no external MCP server and no per-domain connector config.
They are registered globally in InlineToolRegistry at startup (see main.py)
so any domain can opt-in by listing the tool name in its inline_tools field.

Tools shipped:
  - get_current_datetime  (always-on, zero dependencies)
  - search_web            (LLM-native web search when supported; else Tavily / DuckDuckGo)
  - call_http             (generic HTTP webhook/REST caller — SSRF-hardened)
  - summarize_text        (LLM-powered — uses the harness's own configured model)
"""

from __future__ import annotations

from datetime import UTC, datetime

import structlog
from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from src.tools.customer_tools import get_customer_history, remember_customer_fact
from src.tools.http_tool import (
    CallHttpInput,
    build_call_http_tool,
)
from src.tools.policy import ALWAYS_ON_TOOL_NAMES

log = structlog.get_logger(__name__)

__all__ = [
    "ALWAYS_ON_TOOLS",
    "BUILTIN_TOOLS",
    "BUILTIN_TOOL_UI",
    "CallHttpInput",
    "build_call_http_tool",
]

# ---------------------------------------------------------------------------
# get_current_datetime
# ---------------------------------------------------------------------------


def _get_current_datetime() -> str:
    """Returns the current UTC date and time in ISO-8601 format."""
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%SZ")


get_current_datetime = StructuredTool.from_function(
    func=_get_current_datetime,
    name="get_current_datetime",
    description=(
        "Returns the current date and time in UTC (ISO-8601). "
        "Use this whenever the user asks about the current time, date, day of week, "
        "or any time-relative question. "
        "IMPORTANT: this is UTC, not local time. If you are working for a business "
        "in another timezone, the local date can be a day ahead or behind this "
        "value — resolve 'today' and 'tomorrow' against the local date you were "
        "given in context, not against this result."
    ),
    return_direct=False,
)


# ---------------------------------------------------------------------------
# search_web
# ---------------------------------------------------------------------------


class SearchWebInput(BaseModel):
    query: str = Field(..., description="The search query to look up on the web.")
    max_results: int = Field(
        default=5, ge=1, le=10, description="Maximum number of results to return."
    )


async def _search_web(query: str, max_results: int = 5) -> str:
    """Search the web: LLM-native when supported, else Tavily / DuckDuckGo."""
    from src.tools.web_search import search_web_with_fallback

    return await search_web_with_fallback(query, max_results)


search_web = StructuredTool.from_function(
    coroutine=_search_web,
    name="search_web",
    description=(
        "Search the live web for current information. Use for recent events, news, "
        "product facts, or anything that needs up-to-date sources. "
        "Uses the model's built-in web search when available, otherwise a search provider."
    ),
    args_schema=SearchWebInput,
    return_direct=False,
)


call_http = build_call_http_tool()


# ---------------------------------------------------------------------------
# summarize_text
# ---------------------------------------------------------------------------


class SummarizeTextInput(BaseModel):
    text: str = Field(..., description="The text content to summarize.")
    max_sentences: int = Field(
        default=5,
        ge=1,
        le=20,
        description="Target summary length in sentences.",
    )
    focus: str = Field(
        default="",
        description="Optional focus area (e.g. 'key action items', 'dates and deadlines').",
    )


async def _summarize_text(text: str, max_sentences: int = 5, focus: str = "") -> str:
    """Summarize text using the harness's LLM (async to avoid blocking the loop)."""
    from langchain_core.messages import HumanMessage

    from src.core.llm import get_chat_model

    focus_clause = f" Focus specifically on: {focus}." if focus else ""
    prompt = (
        f"Summarize the following text in {max_sentences} sentences or fewer.{focus_clause}\n\n"
        f"TEXT:\n{text[:8000]}"
    )
    try:
        model = get_chat_model()
        result = await model.ainvoke([HumanMessage(content=prompt)])
        return str(result.content)
    except Exception as exc:
        return f"Summarization failed: {exc}"


summarize_text = StructuredTool.from_function(
    coroutine=_summarize_text,
    name="summarize_text",
    description=(
        "Summarize a long piece of text into a concise form. "
        "Use this when the user provides a document, article, email, or any long content "
        "and asks for a summary, highlights, or key points."
    ),
    args_schema=SummarizeTextInput,
    return_direct=False,
)


# ---------------------------------------------------------------------------
# Catalog
# ---------------------------------------------------------------------------

BUILTIN_TOOLS: dict[str, StructuredTool] = {
    "get_current_datetime": get_current_datetime,
    "get_customer_history": get_customer_history,
    "remember_customer_fact": remember_customer_fact,
    "search_web": search_web,
    "call_http": call_http,
    "summarize_text": summarize_text,
}

ALWAYS_ON_TOOLS: list[str] = list(ALWAYS_ON_TOOL_NAMES)

# Human-facing catalog copy (agent tool descriptions stay more instructional).
BUILTIN_TOOL_UI: dict[str, dict[str, str]] = {
    "get_current_datetime": {
        "label": "Current date & time",
        "summary": "Always available. Lets the agent answer questions about today, schedules, and deadlines.",
    },
    "get_customer_history": {
        "label": "Customer history",
        "summary": "Always available. Lets the agent look up a returning customer's earlier chats, bookings and saved facts (only on channels that prove who is writing).",
    },
    "remember_customer_fact": {
        "label": "Remember customer facts",
        "summary": "Always available. Lets the agent save lasting facts about a customer, like preferences, for next time.",
    },
    "search_web": {
        "label": "Web search",
        "summary": "Looks up live information online. Uses the model's built-in search when supported, otherwise a search provider.",
    },
    "call_http": {
        "label": "Call a website / API",
        "summary": "Fetches or posts data to approved HTTPS addresses when the agent needs an external system.",
    },
    "summarize_text": {
        "label": "Summarize text",
        "summary": "Shortens long documents, emails, or notes into a clear summary.",
    },
}
