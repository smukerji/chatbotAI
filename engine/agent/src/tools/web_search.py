"""Web search with provider-native first, then third-party fallbacks.

Order:
  1. LLM-native web search when the harness provider supports it
     (OpenAI Responses `web_search`, Anthropic `web_search_*` tool)
  2. Tavily (TAVILY_API_KEY)
  3. DuckDuckGo Instant Answer

Keeps a single `search_web` tool surface for agents while preferring native
search quality/cost when the configured model stack can do it.
"""

from __future__ import annotations

import os
from typing import Any

import httpx
import structlog

from src.core.config import get_llm_settings

log = structlog.get_logger(__name__)

_OPENAI_NATIVE_PROVIDERS = frozenset({"openai", "azure_openai"})
_ANTHROPIC_NATIVE_PROVIDERS = frozenset(
    {"anthropic", "anthropic_bedrock", "google_anthropic_vertex"}
)


def _openai_key() -> str | None:
    """A key valid against api.openai.com specifically. LLM_API_KEY only counts
    when LLM_PROVIDER is OpenAI itself — under the default PROVIDER=vercel it
    holds a Vercel AI Gateway key, which api.openai.com would reject."""
    settings = get_llm_settings()
    generic = settings.API_KEY if _provider() in _OPENAI_NATIVE_PROVIDERS else None
    return settings.OPENAI_API_KEY or generic or os.environ.get("OPENAI_API_KEY")


def _anthropic_key() -> str | None:
    settings = get_llm_settings()
    return settings.ANTHROPIC_API_KEY or os.environ.get("ANTHROPIC_API_KEY")


def _provider() -> str:
    return (get_llm_settings().PROVIDER or "vercel").lower()


def _model() -> str:
    """The harness default model, stripped of any Vercel AI Gateway
    "creator/" prefix — the native search calls below go straight to the
    vendor APIs, which only know their own bare model ids."""
    model = get_llm_settings().MODEL or "gpt-5.4"
    return model.split("/", 1)[1] if "/" in model else model


def _format_results(query: str, rows: list[dict[str, str]], *, source: str) -> str:
    if not rows:
        return ""
    body = "\n\n".join(
        f"**{r.get('title') or 'Result'}**\n{r.get('url') or ''}\n{r.get('content') or ''}".strip()
        for r in rows
    )
    return f"Web search results for '{query}' (via {source}):\n\n{body}"


async def _search_openai_native(query: str, max_results: int) -> str | None:
    """OpenAI Responses API built-in web_search tool."""
    api_key = _openai_key()
    if not api_key:
        return None
    model = _model()
    # Same guard as the Anthropic path: this endpoint only knows OpenAI ids.
    if not model.startswith(("gpt-", "o1", "o3", "o4")):
        model = "gpt-4.1"
    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            response = await client.post(
                "https://api.openai.com/v1/responses",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": model,
                    "tools": [{"type": "web_search"}],
                    "tool_choice": "auto",
                    "input": (
                        f"Search the web for: {query}\n"
                        f"Return up to {max_results} concise findings with titles, URLs, and short excerpts."
                    ),
                },
            )
            if not response.is_success:
                log.warning(
                    "openai_native_web_search_http",
                    status=response.status_code,
                    body=response.text[:300],
                )
                return None
            data = response.json()
            text = _extract_openai_response_text(data)
            if text:
                return f"Web search results for '{query}' (via OpenAI native web search):\n\n{text}"
    except Exception as exc:
        log.warning("openai_native_web_search_failed", error=str(exc))
    return None


def _extract_openai_response_text(data: dict[str, Any]) -> str:
    """Prefer output_text; otherwise flatten message content blocks."""
    output_text = data.get("output_text")
    if isinstance(output_text, str) and output_text.strip():
        return output_text.strip()

    chunks: list[str] = []
    for item in data.get("output") or []:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "message":
            for part in item.get("content") or []:
                if isinstance(part, dict) and part.get("type") in {"output_text", "text"}:
                    text = part.get("text")
                    if text:
                        chunks.append(str(text))
        if item.get("type") == "web_search_call":
            # Status-only; citations usually land in message annotations.
            continue
    return "\n\n".join(chunks).strip()


async def _search_anthropic_native(query: str, max_results: int) -> str | None:
    """Anthropic Messages API web search tool (server-side)."""
    api_key = _anthropic_key()
    if not api_key:
        return None
    model = _model()
    # Fall back to a known Claude model if the harness default is an OpenAI id.
    if not model.startswith("claude"):
        model = "claude-sonnet-4-5"
    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            response = await client.post(
                "https://api.anthropic.com/v1/messages",
                headers={
                    "x-api-key": api_key,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                json={
                    "model": model,
                    "max_tokens": 2048,
                    "tools": [
                        {
                            "type": "web_search_20250305",
                            "name": "web_search",
                            "max_uses": max(1, min(max_results, 5)),
                        }
                    ],
                    "messages": [
                        {
                            "role": "user",
                            "content": (
                                f"Search the web for: {query}\n"
                                f"Summarize up to {max_results} useful findings with sources."
                            ),
                        }
                    ],
                },
            )
            if not response.is_success:
                log.warning(
                    "anthropic_native_web_search_http",
                    status=response.status_code,
                    body=response.text[:300],
                )
                return None
            data = response.json()
            text = _extract_anthropic_text(data)
            if text:
                return (
                    f"Web search results for '{query}' (via Anthropic native web search):\n\n{text}"
                )
    except Exception as exc:
        log.warning("anthropic_native_web_search_failed", error=str(exc))
    return None


def _extract_anthropic_text(data: dict[str, Any]) -> str:
    chunks: list[str] = []
    for block in data.get("content") or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and block.get("text"):
            chunks.append(str(block["text"]))
    return "\n\n".join(chunks).strip()


async def _search_tavily(query: str, max_results: int) -> str | None:
    tavily_key = os.environ.get("TAVILY_API_KEY")
    if not tavily_key:
        return None
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.post(
                "https://api.tavily.com/search",
                json={
                    "api_key": tavily_key,
                    "query": query,
                    "max_results": max_results,
                    "search_depth": "basic",
                },
            )
            if not response.is_success:
                return None
            data = response.json()
            rows = [
                {
                    "title": str(r.get("title") or "No title"),
                    "url": str(r.get("url") or ""),
                    "content": str(r.get("content") or ""),
                }
                for r in (data.get("results") or [])[:max_results]
            ]
            formatted = _format_results(query, rows, source="Tavily")
            return formatted or None
    except Exception as exc:
        log.warning("tavily_search_failed", error=str(exc))
    return None


async def _search_duckduckgo(query: str) -> str | None:
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(
                "https://api.duckduckgo.com/",
                params={"q": query, "format": "json", "no_redirect": "1"},
                headers={"User-Agent": "BellaverseAgentHarness/1.0"},
            )
            if not response.is_success:
                return None
            data = response.json()
            abstract = data.get("AbstractText") or data.get("Answer") or ""
            if abstract:
                return f"Search result for '{query}' (via DuckDuckGo):\n\n{abstract}"
            return (
                f"No instant answer found for '{query}'. "
                f"Try browsing: https://duckduckgo.com/?q={query.replace(' ', '+')}"
            )
    except Exception as exc:
        log.warning("duckduckgo_search_failed", error=str(exc))
    return None


async def search_web_with_fallback(query: str, max_results: int = 5) -> str:
    """Prefer native LLM web search, then Tavily, then DuckDuckGo."""
    provider = _provider()
    max_results = max(1, min(int(max_results or 5), 10))

    if provider in _OPENAI_NATIVE_PROVIDERS:
        native = await _search_openai_native(query, max_results)
        if native:
            return native
        log.info("web_search_fallback", from_provider="openai_native", to="tavily")
    elif provider in _ANTHROPIC_NATIVE_PROVIDERS:
        native = await _search_anthropic_native(query, max_results)
        if native:
            return native
        log.info("web_search_fallback", from_provider="anthropic_native", to="tavily")
    else:
        # Opportunistic: if OpenAI keys exist even when default provider is elsewhere.
        if _openai_key():
            native = await _search_openai_native(query, max_results)
            if native:
                return native

    tavily = await _search_tavily(query, max_results)
    if tavily:
        return tavily

    ddg = await _search_duckduckgo(query)
    if ddg:
        return ddg

    return f"Search unavailable. No results found for '{query}'."
