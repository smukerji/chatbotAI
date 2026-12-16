"""Normalize provider-specific message content into display-safe text."""

from __future__ import annotations

import base64
from typing import Any

_TEXT_BLOCK_TYPES = frozenset({"text", "output_text", "reasoning_summary"})
_INTERNAL_INTERRUPT_PREFIXES = ("interrupt(value=", "(interrupt(value=")


def display_text(content: Any) -> str:
    """Return only user-displayable text from a LangChain content value.

    Providers use different blocks for text, tool calls, images, and
    artifacts. Rendering their Python representation leaks opaque payloads
    into chat, so unknown content stays out of the text stream.
    """
    if isinstance(content, str):
        return (
            ""
            if _looks_like_base64_payload(content) or _looks_like_internal_interrupt(content)
            else content
        )
    if not isinstance(content, list):
        return ""

    parts: list[str] = []
    for block in content:
        if isinstance(block, str):
            if not _looks_like_base64_payload(block) and not _looks_like_internal_interrupt(block):
                parts.append(block)
            continue
        if not isinstance(block, dict) or block.get("type") not in _TEXT_BLOCK_TYPES:
            continue
        text = block.get("text") or block.get("content")
        if isinstance(text, str) and not _looks_like_base64_payload(text):
            parts.append(text)
    return "".join(parts)


def _looks_like_internal_interrupt(value: str) -> bool:
    """Do not render LangGraph's Python interrupt representation as chat text."""
    return value.lstrip().casefold().startswith(_INTERNAL_INTERRUPT_PREFIXES)


def _looks_like_base64_payload(value: str) -> bool:
    """Hide large opaque payloads rather than rendering them as assistant text."""
    compact = "".join(value.split())
    if len(compact) < 512 or len(compact) % 4:
        return False
    try:
        base64.b64decode(compact, validate=True)
    except ValueError:
        return False
    return True
