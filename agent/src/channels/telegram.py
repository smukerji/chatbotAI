"""Telegram Bot API adapter with narrow, redacted error boundaries."""

from __future__ import annotations

import secrets
from typing import Any

import httpx

from src.channels.providers import (
    InboundCallback,
    InboundEvent,
    InboundText,
    InboundUnsupportedContent,
    LiveProgress,
    LiveReply,
)
from src.channels.telegram_format import TelegramFormattedText, format_telegram_text

_API_ROOT = "https://api.telegram.org"
_MAX_MESSAGE_CHARACTERS = 3_800
_SYSTEM_COMMANDS = [
    {"command": "help", "description": "See how to use this assistant"},
    {"command": "new", "description": "Start a new conversation"},
    {"command": "status", "description": "Check the current conversation"},
    {"command": "stop", "description": "Stop or cancel the pending change"},
]


class TelegramProviderError(RuntimeError):
    """A user-safe failure from Telegram; token and provider payload stay private."""

    def __init__(self, message: str, *, status_code: int | None = None, detail: str = "") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.detail = detail

    @property
    def is_format_error(self) -> bool:
        detail = self.detail.lower()
        return self.status_code == 400 and ("parse entities" in detail or "can't parse" in detail)

    @property
    def is_transient(self) -> bool:
        """Only network, rate-limit, and server failures should retry an inbox event."""
        return self.status_code is None or self.status_code == 429 or self.status_code >= 500


class TelegramAdapter:
    provider = "telegram"

    def __init__(self, *, rich_drafts_enabled: bool = False) -> None:
        self._rich_drafts_enabled = rich_drafts_enabled

    async def verify_token(self, token: str) -> dict[str, Any]:
        result = await self._call(token, "getMe")
        return {
            "id": str(result["id"]),
            "username": result.get("username", ""),
            "first_name": result.get("first_name", ""),
            "can_join_groups": bool(result.get("can_join_groups")),
        }

    async def register_webhook(self, token: str, *, url: str, secret: str) -> None:
        await self._call(
            token,
            "setWebhook",
            {"url": url, "secret_token": secret, "allowed_updates": ["message", "callback_query"]},
        )
        webhook = await self.get_webhook_info(token)
        if webhook.get("url") != url:
            raise TelegramProviderError(
                "Telegram did not retain the requested webhook URL. Verify the public tunnel and try again."
            )

    async def get_webhook_info(self, token: str) -> dict[str, Any]:
        """Return the safe operational subset of Telegram's webhook state."""
        webhook = await self._call(token, "getWebhookInfo")
        return {
            key: webhook[key]
            for key in (
                "url",
                "pending_update_count",
                "last_error_date",
                "last_error_message",
                "has_custom_certificate",
                "max_connections",
            )
            if key in webhook
        }

    async def update_profile(self, token: str, config: dict[str, Any]) -> None:
        if config.get("display_name"):
            await self._call(token, "setMyName", {"name": config["display_name"]})
        if config.get("description"):
            await self._call(token, "setMyDescription", {"description": config["description"]})
        if config.get("short_description"):
            await self._call(
                token, "setMyShortDescription", {"short_description": config["short_description"]}
            )
        await self._call(token, "setMyCommands", {"commands": _menu_commands(config)})
        await self.restore_command_menu(token)

    async def restore_command_menu(self, token: str) -> None:
        # This is deliberately the native command menu, not a Web App launcher.
        # Existing saved menu URLs are ignored so a publish always restores the
        # predictable in-chat command experience.
        await self._call(token, "setChatMenuButton", {"menu_button": {"type": "commands"}})

    def parse_update(self, payload: dict[str, Any], *, credential: str = "") -> InboundEvent | None:
        # Credential is passed by the transport-neutral dispatcher; Telegram
        # already receives its token at outbound call time.
        del credential
        update_id = payload.get("update_id")
        if update_id is None:
            return None
        if message := payload.get("message"):
            text = str(message.get("text") or "").strip()
            sender = message.get("from") or {}
            chat = message.get("chat") or {}
            if text and sender.get("id") and chat.get("id"):
                return InboundText(
                    event_id=str(update_id),
                    user_id=str(sender["id"]),
                    chat_id=str(chat["id"]),
                    text=text,
                    display_name=_display_name(sender),
                )
            content_kind = _unsupported_content_kind(message)
            if content_kind and sender.get("id") and chat.get("id"):
                return InboundUnsupportedContent(
                    event_id=str(update_id),
                    user_id=str(sender["id"]),
                    chat_id=str(chat["id"]),
                    content_kind=content_kind,
                    display_name=_display_name(sender),
                )
        if callback := payload.get("callback_query"):
            sender = callback.get("from") or {}
            message = callback.get("message") or {}
            chat = message.get("chat") or {}
            if callback.get("id") and callback.get("data") and sender.get("id") and chat.get("id"):
                return InboundCallback(
                    event_id=str(update_id),
                    callback_id=str(callback["id"]),
                    user_id=str(sender["id"]),
                    chat_id=str(chat["id"]),
                    data=str(callback["data"]),
                    display_name=_display_name(sender),
                    message_id=str(message["message_id"]) if message.get("message_id") else None,
                )
        return None

    async def send_typing(self, token: str, chat_id: str) -> None:
        await self._call(token, "sendChatAction", {"chat_id": chat_id, "action": "typing"})

    async def send_message(
        self,
        token: str,
        chat_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
        quick_replies: list[list[str]] | None = None,
    ) -> str:
        formatted = format_telegram_text(text)
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "text": formatted.html,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if buttons:
            payload["reply_markup"] = {"inline_keyboard": buttons}
        elif quick_replies:
            payload["reply_markup"] = {
                "keyboard": [[{"text": label} for label in row] for row in quick_replies],
                "resize_keyboard": True,
                "one_time_keyboard": False,
            }
        result = await self._send_with_format_fallback(token, "sendMessage", payload, formatted)
        return str(result["message_id"])

    async def edit_message(
        self,
        token: str,
        chat_id: str,
        message_id: str,
        text: str,
        *,
        buttons: list[list[dict[str, str]]] | None = None,
    ) -> None:
        formatted = format_telegram_text(text)
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "message_id": int(message_id),
            "text": formatted.html,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if buttons is not None:
            payload["reply_markup"] = {"inline_keyboard": buttons}
        await self._send_with_format_fallback(token, "editMessageText", payload, formatted)

    async def answer_callback(self, token: str, callback_id: str, text: str = "") -> None:
        await self._call(
            token, "answerCallbackQuery", {"callback_query_id": callback_id, "text": text}
        )

    async def start_live_progress(
        self, token: str, chat_id: str, initial_text: str
    ) -> LiveProgress:
        return LiveProgress(message_id=await self.send_message(token, chat_id, initial_text))

    async def update_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        await self.edit_message(token, chat_id, progress.message_id, text)

    async def finalize_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        await self.edit_message(token, chat_id, progress.message_id, text)

    async def cancel_live_progress(
        self, token: str, chat_id: str, progress: LiveProgress, text: str
    ) -> None:
        await self.edit_message(token, chat_id, progress.message_id, text)

    async def start_live_reply(self, token: str, chat_id: str, initial_text: str) -> LiveReply:
        """Start a durable visible reply; rich drafts are an opt-in enhancement."""
        if not self._rich_drafts_enabled:
            return LiveReply(message_id=await self.send_message(token, chat_id, initial_text))
        draft_id = secrets.randbelow(2_147_483_647) + 1
        try:
            await self._send_rich_draft(token, chat_id, draft_id, initial_text)
            return LiveReply(draft_id=draft_id, mode="rich_draft")
        except TelegramProviderError as exc:
            if not _can_fallback_from_rich_draft(exc):
                raise
        return await self._start_text_draft_or_edit(token, chat_id, draft_id, initial_text)

    async def update_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> None:
        preview = _stream_preview(text)
        if reply.mode == "rich_draft" and reply.draft_id:
            try:
                await self._send_rich_draft(token, chat_id, reply.draft_id, preview)
                return
            except TelegramProviderError as exc:
                if not _can_fallback_from_rich_draft(exc):
                    raise
                await self._replace_with_text_draft_or_edit(token, chat_id, reply, preview)
                return
        if reply.mode == "text_draft" and reply.draft_id:
            try:
                await self._send_text_draft(token, chat_id, reply.draft_id, preview)
                return
            except TelegramProviderError as exc:
                if not _text_draft_unsupported(exc):
                    raise
                reply.mode = "edit"
                reply.message_id = await self.send_message(token, chat_id, preview)
                return
        if reply.message_id:
            await self.edit_message(token, chat_id, reply.message_id, preview)

    async def finalize_live_reply(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> str:
        chunks = _split_message(text)
        if reply.mode == "rich_draft":
            try:
                first_message_id = ""
                for chunk in chunks:
                    result = await self._call(
                        token,
                        "sendRichMessage",
                        {"chat_id": chat_id, "rich_message": {"markdown": chunk}},
                    )
                    if not first_message_id:
                        first_message_id = str(result["message_id"])
                return first_message_id
            except TelegramProviderError as exc:
                if not _can_fallback_from_rich_draft(exc):
                    raise
                # A temporary draft never becomes visible history. If Telegram
                # rejects rich rendering, preserve the completed answer with
                # our safe HTML renderer instead of failing the whole turn.
                return await self._send_final_messages(token, chat_id, chunks)
        if reply.mode == "text_draft":
            return await self._send_final_messages(token, chat_id, chunks)
        if reply.message_id:
            await self.edit_message(token, chat_id, reply.message_id, chunks[0])
            for chunk in chunks[1:]:
                await self.send_message(token, chat_id, chunk)
            return reply.message_id
        first_message_id = await self.send_message(token, chat_id, chunks[0])
        for chunk in chunks[1:]:
            await self.send_message(token, chat_id, chunk)
        return first_message_id

    async def _start_text_draft_or_edit(
        self, token: str, chat_id: str, draft_id: int, text: str
    ) -> LiveReply:
        reply = LiveReply(draft_id=draft_id, mode="text_draft")
        await self._replace_with_text_draft_or_edit(token, chat_id, reply, text)
        return reply

    async def _replace_with_text_draft_or_edit(
        self, token: str, chat_id: str, reply: LiveReply, text: str
    ) -> None:
        if reply.draft_id:
            try:
                await self._send_text_draft(token, chat_id, reply.draft_id, text)
                reply.mode = "text_draft"
                return
            except TelegramProviderError as exc:
                if not _text_draft_unsupported(exc):
                    raise
        reply.mode = "edit"
        reply.message_id = await self.send_message(token, chat_id, text)

    async def _send_final_messages(self, token: str, chat_id: str, chunks: list[str]) -> str:
        first_message_id = await self.send_message(token, chat_id, chunks[0])
        for chunk in chunks[1:]:
            await self.send_message(token, chat_id, chunk)
        return first_message_id

    async def replace_with_approval(
        self,
        token: str,
        chat_id: str,
        reply: LiveReply,
        text: str,
        buttons: list[list[dict[str, str]]],
    ) -> str:
        # Drafts are temporary. The approval must be a durable, actionable
        # message so a participant can return to it later.
        if reply.message_id:
            await self.edit_message(token, chat_id, reply.message_id, text, buttons=buttons)
            return reply.message_id
        return await self.send_message(token, chat_id, text, buttons=buttons)

    async def cancel_live_reply(self, token: str, chat_id: str, reply: LiveReply) -> None:
        # Telegram rich drafts expire after 30 seconds and have no delete API.
        # A durable fallback message is deliberately left intact for visibility.
        if reply.mode == "edit" and reply.message_id:
            await self.edit_message(token, chat_id, reply.message_id, "Response stopped.")

    async def _send_rich_draft(self, token: str, chat_id: str, draft_id: int, text: str) -> None:
        await self._call(
            token,
            "sendRichMessageDraft",
            {
                "chat_id": chat_id,
                "draft_id": draft_id,
                "rich_message": {"markdown": text},
            },
        )

    async def _send_text_draft(self, token: str, chat_id: str, draft_id: int, text: str) -> None:
        formatted = format_telegram_text(text)
        await self._send_with_format_fallback(
            token,
            "sendMessageDraft",
            {
                "chat_id": chat_id,
                "draft_id": draft_id,
                "text": formatted.html,
                "parse_mode": "HTML",
            },
            formatted,
        )

    async def _call(
        self, token: str, method: str, payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(15.0)) as client:
                response = await client.post(f"{_API_ROOT}/bot{token}/{method}", json=payload or {})
                body = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise TelegramProviderError("Telegram could not be reached. Please try again.") from exc
        if response.is_error or not body.get("ok"):
            description = str(body.get("description") or "")
            raise TelegramProviderError(
                (
                    f"Telegram rejected {method}: {description}"
                    if description
                    else f"Telegram rejected {method}. Verify the bot connection."
                ),
                status_code=response.status_code,
                detail=description,
            )
        result = body.get("result")
        return result if isinstance(result, dict) else {"value": result}

    async def _send_with_format_fallback(
        self,
        token: str,
        method: str,
        payload: dict[str, Any],
        formatted: TelegramFormattedText,
    ) -> dict[str, Any]:
        try:
            return await self._call(token, method, payload)
        except TelegramProviderError as exc:
            if not exc.is_format_error:
                raise
            plain_payload = {**payload, "text": formatted.plain}
            plain_payload.pop("parse_mode", None)
            return await self._call(token, method, plain_payload)


def _display_name(sender: dict[str, Any]) -> str:
    value = " ".join(part for part in (sender.get("first_name"), sender.get("last_name")) if part)
    return value or str(sender.get("username") or "Telegram user")


def _unsupported_content_kind(message: dict[str, Any]) -> str:
    """Return a safe label without reading or retaining an attachment payload."""
    content_types = {
        "document": "files",
        "photo": "photos",
        "video": "videos",
        "audio": "audio",
        "voice": "voice messages",
        "animation": "animations",
        "sticker": "stickers",
        "video_note": "video notes",
        "contact": "contacts",
        "location": "locations",
        "poll": "polls",
        "venue": "locations",
    }
    return next((label for key, label in content_types.items() if key in message), "")


def _menu_commands(config: dict[str, Any]) -> list[dict[str, str]]:
    """Keep operational commands available while allowing domain-specific shortcuts."""
    commands = {item["command"]: item for item in _SYSTEM_COMMANDS}
    for item in config.get("commands") or []:
        command = str(item.get("command") or "").lstrip("/")
        description = str(item.get("description") or "")
        if command and description:
            commands[command] = {"command": command, "description": description}
    return list(commands.values())


def _rich_draft_unsupported(error: TelegramProviderError) -> bool:
    detail = error.detail.casefold()
    return error.status_code in {400, 404} and any(
        marker in detail
        for marker in ("method not found", "not found", "unsupported", "rich message")
    )


def _can_fallback_from_rich_draft(error: TelegramProviderError) -> bool:
    """Rich drafts are optional presentation, never a reason to lose a reply."""
    return _rich_draft_unsupported(error) or error.is_format_error


def _text_draft_unsupported(error: TelegramProviderError) -> bool:
    detail = error.detail.casefold()
    return error.status_code in {400, 404} and any(
        marker in detail for marker in ("method not found", "unsupported")
    )


def _stream_preview(text: str) -> str:
    """Keep draft and edit updates inside Telegram's message limit."""
    if len(text) <= _MAX_MESSAGE_CHARACTERS:
        return text
    return f"{text[: _MAX_MESSAGE_CHARACTERS - 1]}…"


def _split_message(text: str) -> list[str]:
    """Split a final answer at natural boundaries before Telegram rejects it."""
    if len(text) <= _MAX_MESSAGE_CHARACTERS:
        return [text or "I couldn't generate a response."]

    chunks: list[str] = []
    remaining = text
    while len(remaining) > _MAX_MESSAGE_CHARACTERS:
        boundary = max(
            remaining.rfind("\n\n", 0, _MAX_MESSAGE_CHARACTERS),
            remaining.rfind("\n", 0, _MAX_MESSAGE_CHARACTERS),
            remaining.rfind(" ", 0, _MAX_MESSAGE_CHARACTERS),
        )
        if boundary <= 0:
            boundary = _MAX_MESSAGE_CHARACTERS
        chunks.append(remaining[:boundary].rstrip())
        remaining = remaining[boundary:].lstrip()
    if remaining:
        chunks.append(remaining)
    return chunks
