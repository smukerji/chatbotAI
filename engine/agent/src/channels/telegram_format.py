"""Safe Markdown-to-Telegram HTML rendering at the channel delivery boundary."""

from __future__ import annotations

import re
from dataclasses import dataclass
from html import escape, unescape

_FENCE_START = re.compile(r"^```(?P<language>[A-Za-z0-9_+-]*)\s*$")
_HEADING = re.compile(r"^#{1,6}\s+(?P<text>.+)$")
_UNORDERED_ITEM = re.compile(r"^\s*[-*+]\s+(?P<text>.+)$")
_ORDERED_ITEM = re.compile(r"^\s*(?P<number>\d+)[.)]\s+(?P<text>.+)$")
_BLOCK_QUOTE = re.compile(r"^>\s?(?P<text>.*)$")
_LINK = re.compile(r"\[([^\]\n]+)]\((https?://[^\s)]+)\)")
_CODE = re.compile(r"`([^`\n]+)`")
_BOLD = re.compile(r"\*\*([^*\n]+)\*\*")
_UNDERLINE = re.compile(r"__([^_\n]+)__")
_STRIKE = re.compile(r"~~([^~\n]+)~~")
_ITALIC = re.compile(r"(?<!\*)\*([^*\n]+)\*(?!\*)")
_URL = re.compile(r"(?<![\w\"'=])(https?://[^\s<>]+)")


@dataclass(frozen=True)
class TelegramFormattedText:
    """A Telegram-safe rich representation and a recovery-safe plain alternative."""

    html: str
    plain: str


def format_telegram_text(markdown: str) -> TelegramFormattedText:
    """Render common LLM Markdown without changing the source used by other channels."""
    source = markdown or "…"
    rendered: list[str] = []
    code_lines: list[str] = []
    code_language = ""

    for line in source.splitlines():
        fence = _FENCE_START.match(line)
        if fence:
            if code_lines:
                rendered.append(_render_fenced_code("\n".join(code_lines), code_language))
                code_lines = []
                code_language = ""
            else:
                code_language = fence.group("language")
            continue
        if code_language or code_lines:
            code_lines.append(line)
            continue
        rendered.append(_render_line(line))

    if code_language or code_lines:
        rendered.append(_render_fenced_code("\n".join(code_lines), code_language))

    html_text = "\n".join(rendered)
    return TelegramFormattedText(html=html_text, plain=_plain_text(html_text))


def _render_line(line: str) -> str:
    if heading := _HEADING.match(line):
        return f"<b>{_render_inline(heading.group('text'))}</b>"
    if item := _UNORDERED_ITEM.match(line):
        return f"• {_render_inline(item.group('text'))}"
    if item := _ORDERED_ITEM.match(line):
        return f"{item.group('number')}. {_render_inline(item.group('text'))}"
    if quote := _BLOCK_QUOTE.match(line):
        return f"│ {_render_inline(quote.group('text'))}"
    return _render_inline(line)


def _render_fenced_code(code: str, language: str) -> str:
    escaped = escape(code, quote=False)
    if language:
        return f'<pre><code class="language-{escape(language, quote=True)}">{escaped}</code></pre>'
    return f"<pre>{escaped}</pre>"


def _render_inline(text: str) -> str:
    escaped = escape(text, quote=False)
    protected: list[str] = []

    def preserve(value: str) -> str:
        protected.append(value)
        return f"\x00{len(protected) - 1}\x00"

    escaped = _CODE.sub(lambda match: preserve(f"<code>{match.group(1)}</code>"), escaped)
    escaped = _LINK.sub(
        lambda match: preserve(
            f'<a href="{escape(match.group(2), quote=True)}">{_render_inline(match.group(1))}</a>'
        ),
        escaped,
    )
    escaped = _URL.sub(lambda match: preserve(_autolink(match.group(1))), escaped)
    escaped = _BOLD.sub(r"<b>\1</b>", escaped)
    escaped = _UNDERLINE.sub(r"<u>\1</u>", escaped)
    escaped = _STRIKE.sub(r"<s>\1</s>", escaped)
    escaped = _ITALIC.sub(r"<i>\1</i>", escaped)

    for index, value in enumerate(protected):
        escaped = escaped.replace(f"\x00{index}\x00", value)
    return escaped


def _autolink(url: str) -> str:
    punctuation = ".,!?;:"
    suffix = ""
    while url and url[-1] in punctuation:
        suffix = url[-1] + suffix
        url = url[:-1]
    return f'<a href="{escape(url, quote=True)}">{url}</a>{suffix}'


def _plain_text(html_text: str) -> str:
    without_tags = re.sub(r"<[^>]+>", "", html_text)
    return unescape(without_tags) or "…"
