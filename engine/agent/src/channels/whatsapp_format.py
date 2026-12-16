"""Markdown-to-WhatsApp rendering at the channel delivery boundary.

WhatsApp is plain text with a small markup vocabulary, so unlike Telegram there
is no HTML to escape and no parse mode that can reject a message. The work here
is translating what the model writes into the four marks WhatsApp understands
and stripping everything it does not, so no raw Markdown ever reaches a reader.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_FENCE = re.compile(r"^```(?P<language>[A-Za-z0-9_+-]*)\s*$")
_HEADING = re.compile(r"^#{1,6}\s+(?P<text>.+)$")
_UNORDERED_ITEM = re.compile(r"^(?P<indent>\s*)[-*+]\s+(?P<text>.+)$")
_ORDERED_ITEM = re.compile(r"^(?P<indent>\s*)(?P<number>\d+)[.)]\s+(?P<text>.+)$")
_BLOCK_QUOTE = re.compile(r"^>\s?(?P<text>.*)$")
_HORIZONTAL_RULE = re.compile(r"^\s*([-*_])\s*(\1\s*){2,}$")
_LINK = re.compile(r"\[([^\]\n]+)]\((https?://[^\s)]+)\)")
_CODE = re.compile(r"`([^`\n]+)`")

# Ordering matters: every two-character mark must be consumed before the
# one-character mark that is its prefix, or "**bold**" degrades into stray
# asterisks around an italic run.
_BOLD_DOUBLE_STAR = re.compile(r"\*\*([^*\n]+)\*\*")
_BOLD_DOUBLE_UNDERSCORE = re.compile(r"__([^_\n]+)__")
_STRIKE_DOUBLE = re.compile(r"~~([^~\n]+)~~")
_ITALIC_SINGLE_STAR = re.compile(r"(?<![\w*])\*([^*\n]+)\*(?![\w*])")
_ITALIC_SINGLE_UNDERSCORE = re.compile(r"(?<![\w_])_([^_\n]+)_(?![\w_])")

_PLACEHOLDER = "\x00{}\x00"


@dataclass(frozen=True)
class WhatsAppFormattedText:
    """WhatsApp-ready text plus the marker-free alternative used for audit rows."""

    text: str
    plain: str


def format_whatsapp_text(markdown: str) -> WhatsAppFormattedText:
    """Render common LLM Markdown into WhatsApp's own marks.

    Fenced code is captured first and never scanned for inline marks, so an
    asterisk inside a code sample survives verbatim.
    """
    source = markdown or "…"
    rendered: list[str] = []
    code_lines: list[str] = []
    in_fence = False

    for line in source.splitlines():
        if _FENCE.match(line):
            if in_fence:
                rendered.append(_render_fenced_code("\n".join(code_lines)))
                code_lines = []
                in_fence = False
            else:
                in_fence = True
            continue
        if in_fence:
            code_lines.append(line)
            continue
        rendered.append(_render_line(line))

    # An unterminated fence still has to render; dropping it would silently
    # swallow the tail of an answer.
    if in_fence or code_lines:
        rendered.append(_render_fenced_code("\n".join(code_lines)))

    text = "\n".join(rendered).strip() or "…"
    return WhatsAppFormattedText(text=text, plain=_plain_text(text))


def _render_line(line: str) -> str:
    if _HORIZONTAL_RULE.match(line):
        return "──────────"
    if heading := _HEADING.match(line):
        # WhatsApp has no heading; bold is the only available emphasis.
        return f"*{_render_inline(heading.group('text'))}*"
    if item := _UNORDERED_ITEM.match(line):
        return f"{item.group('indent')}• {_render_inline(item.group('text'))}"
    if item := _ORDERED_ITEM.match(line):
        indent, number = item.group("indent"), item.group("number")
        return f"{indent}{number}. {_render_inline(item.group('text'))}"
    if quote := _BLOCK_QUOTE.match(line):
        return f"> {_render_inline(quote.group('text'))}"
    return _render_inline(line)


def _render_fenced_code(code: str) -> str:
    # The language tag renders literally on WhatsApp, so it is dropped.
    return f"```\n{code}\n```"


def _render_inline(text: str) -> str:
    protected: list[str] = []

    def preserve(value: str) -> str:
        protected.append(value)
        return _PLACEHOLDER.format(len(protected) - 1)

    # Inline code and link targets are captured before any mark substitution so
    # punctuation inside them is never reinterpreted as formatting.
    rendered = _CODE.sub(lambda match: preserve(f"`{match.group(1)}`"), text)
    rendered = _LINK.sub(
        lambda match: preserve(_render_link(match.group(1), match.group(2))), rendered
    )

    # Bold and strike are emitted behind placeholders. WhatsApp's bold mark is a
    # single asterisk, which is also the italic *source* mark, so leaving the
    # result in the string would let the italic rule rewrite finished bold.
    rendered = _BOLD_DOUBLE_STAR.sub(lambda m: preserve(f"*{m.group(1)}*"), rendered)
    rendered = _BOLD_DOUBLE_UNDERSCORE.sub(lambda m: preserve(f"*{m.group(1)}*"), rendered)
    rendered = _STRIKE_DOUBLE.sub(lambda m: preserve(f"~{m.group(1)}~"), rendered)
    rendered = _ITALIC_SINGLE_STAR.sub(r"_\1_", rendered)
    rendered = _ITALIC_SINGLE_UNDERSCORE.sub(r"_\1_", rendered)

    # A preserved run can nest another (bold wrapping a link), so restore until
    # the string stops changing rather than in a single pass.
    for _ in range(len(protected)):
        expanded = rendered
        for index, value in enumerate(protected):
            expanded = expanded.replace(_PLACEHOLDER.format(index), value)
        if expanded == rendered:
            break
        rendered = expanded
    return rendered


def _render_link(label: str, url: str) -> str:
    """WhatsApp auto-links bare URLs but has no anchor markup."""
    if label.strip() == url.strip():
        return url
    return f"{label}: {url}"


def _plain_text(text: str) -> str:
    """Strip WhatsApp marks for delivery audit rows, keeping the words intact."""
    without_fences = text.replace("```", "")
    without_marks = re.sub(r"[*_~`]", "", without_fences)
    return without_marks.strip() or "…"
