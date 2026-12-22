"""Connector from the engine to the Torri app's own data (one per Torri bot).

Torri is one app: chatbotAI owns knowledge, bookings, leads and Shopify data. This
connector exposes that app's tool API (``/api/engine/tools``) to an engine agent:

- the tool catalog is read from the app, so names/schemas never drift;
- every call is scoped to exactly one Torri bot (``business_id`` = chatbotId), fixed
  at registration — the model can never address another bot;
- the conversation (threadId), channel and channel-verified phone are attached from
  the running turn, so lead merging and returning-customer recognition work exactly
  as in the app, and a typed-in phone number is never treated as verified.
"""

from __future__ import annotations

import json
from contextvars import ContextVar
from typing import Any

import httpx
import structlog
from sqlalchemy import select

from src.connectors.errors import TemporarilyUnavailableToolError
from src.core.config import McpAuthType, McpConnectorSettings, get_app_settings

log = structlog.get_logger(__name__)

_TIMEOUT = httpx.Timeout(45.0, connect=5.0)


def connector_name(domain: str) -> str:
    return f"torri-app--{domain}"


class TorriAppClient:
    """ConnectorClient for one Torri bot (same surface as McpClient/RestShimClient)."""

    def __init__(self, bot_id: str, *, base_url: str, api_key: str) -> None:
        self._settings = McpConnectorSettings(
            URL=base_url.rstrip("/") + "/api/engine/tools",
            AUTH_TYPE=McpAuthType.API_KEY,
            API_KEY=api_key,
            BUSINESS_ID=bot_id,
        )
        self._catalog: list[dict[str, Any]] | None = None

    @property
    def business_id(self) -> str:
        return self._settings.BUSINESS_ID

    @property
    def settings(self) -> McpConnectorSettings:
        return self._settings

    def reset(self) -> None:
        self._catalog = None

    async def initialize(self) -> Any:
        await self.list_tools(refresh=True)
        return {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}}

    async def ensure_initialized(self) -> None:
        if self._catalog is None:
            await self.initialize()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._settings.API_KEY}"}

    async def list_tools(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        if self._catalog is not None and not refresh:
            return self._catalog
        try:
            async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
                response = await client.get(self._settings.URL, headers=self._headers())
        except httpx.HTTPError as exc:
            raise TemporarilyUnavailableToolError(
                "The business system is temporarily unavailable. Please try again shortly."
            ) from exc
        if response.status_code != 200:
            raise RuntimeError(f"Torri app tool catalog HTTP {response.status_code}")
        tools = response.json().get("tools") or []
        for tool in tools:  # JSON-schema meta keys the model APIs don't want
            schema = tool.get("inputSchema") or {}
            schema.pop("$schema", None)
        self._catalog = tools
        return tools

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        business_id: str | None = None,  # noqa: ARG002 - scope is fixed at registration
    ) -> Any:
        turn = await _turn_identity()
        body = {
            "chatbotId": self._settings.BUSINESS_ID,
            "threadId": turn.get("threadId") or "",
            "channel": turn.get("channel") or "web",
            "verifiedPhone": turn.get("verifiedPhone") or "",
            "customerMessage": turn.get("customerMessage") or "",
            "args": dict(arguments or {}),
        }
        if not body["threadId"]:
            raise RuntimeError("no active conversation for this tool call")
        try:
            async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
                response = await client.post(
                    f"{self._settings.URL}/{name}", headers=self._headers(), json=body
                )
        except httpx.TimeoutException as exc:
            log.warning("torri_app_tool_timeout", tool=name)
            raise TemporarilyUnavailableToolError(
                "The business system is temporarily unavailable. Please try again shortly."
            ) from exc
        payload = _json(response)
        if response.status_code == 422:  # model sent bad arguments — let it correct them
            return json.dumps({"success": False, "message": payload.get("error", "invalid input")})
        if response.status_code != 200:
            log.warning("torri_app_tool_failed", tool=name, status=response.status_code)
            raise RuntimeError(f"Torri app tool {name!r} failed (HTTP {response.status_code})")
        result = str(payload.get("result", ""))
        if not _looks_failed(result):
            from src.core.observability import _trace_session_id
            from src.services.customer_capture import capture_tool_contact

            await capture_tool_contact(
                bot_id=self._settings.BUSINESS_ID,
                tool=name,
                args=arguments,
                session_id=_trace_session_id.get(),
                relayed=_app_turn.get(),
            )
        return {"content": [{"type": "text", "text": result}]}


def _looks_failed(result: str) -> bool:
    """App tools answer HTTP 200 with a JSON body whose success flag may be false."""
    try:
        data = json.loads(result)
    except ValueError:
        return False
    return isinstance(data, dict) and data.get("success") is False


def _json(response: httpx.Response) -> dict[str, Any]:
    try:
        data = response.json()
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


_app_turn: ContextVar[dict[str, str] | None] = ContextVar("torri_app_turn", default=None)


def set_app_turn_identity(
    *,
    thread_id: str,
    channel: str,
    verified_phone: str,
    visitor_id: str = "",
    customer_message: str = "",
) -> None:
    """For a turn the Torri app relays (POST /engine/bots/{id}/chat): the app's own
    conversation id, its channel, the phone *the app's channel* vouches for and, on the
    website, the widget's per-browser visitor id, plus the customer's own message (the
    knowledge search uses it to find the Q&A pair written for that question; the
    agent's search query is its rewrite). Tool calls in this turn inherit it
    (contextvars copy into child tasks)."""
    _app_turn.set(
        {
            "threadId": thread_id,
            "channel": channel or "web",
            "verifiedPhone": "".join(ch for ch in verified_phone if ch.isdigit()),
            "visitorId": visitor_id,
            "customerMessage": customer_message or "",
        }
    )


def current_visitor_id() -> str:
    """The website widget's visitor id for the turn the app is relaying ("" otherwise)."""
    relayed = _app_turn.get()
    return (relayed or {}).get("visitorId") or ""


async def _turn_identity() -> dict[str, str]:
    """threadId / channel / verified phone for the turn this tool call belongs to.

    A turn relayed by the Torri app carries the app's own identity (see
    set_app_turn_identity). Otherwise the turn's session id is set by
    agents/turn.py for every turn (including an approval resume), and for an
    engine channel conversation the phone comes from the channel participant —
    i.e. the number WhatsApp itself delivered the message from.
    """
    relayed = _app_turn.get()
    if relayed is not None:
        return dict(relayed)

    from src.core.db import get_sessionmaker
    from src.core.observability import _trace_session_id
    from src.models.channel import ChannelConnection, ChannelConversation, ChannelParticipant

    session_id = _trace_session_id.get() or ""
    identity = {"threadId": session_id, "channel": "web", "verifiedPhone": ""}
    if not session_id:
        return identity
    async with get_sessionmaker()() as session:
        row = (
            await session.execute(
                select(ChannelConnection.provider, ChannelParticipant.provider_user_id)
                .join(ChannelConversation, ChannelConversation.connection_id == ChannelConnection.id)
                .join(ChannelParticipant, ChannelParticipant.id == ChannelConversation.participant_id)
                .where(ChannelConversation.session_id == session_id)
            )
        ).first()
    if row is not None:
        identity["channel"] = row[0]
        if row[0] == "whatsapp":
            identity["verifiedPhone"] = "".join(ch for ch in str(row[1]) if ch.isdigit())
    return identity


def register_torri_app_connector(domain: str, bot_id: str) -> str | None:
    """Register (or replace) the connector for one linked bot. Returns its name, or
    None when the Torri app URL / engine key is not configured."""
    from src.connectors.registry import connector_registry

    settings = get_app_settings()
    if not settings.TORRI_APP_URL or not settings.ENGINE_API_KEY:
        return None
    name = connector_name(domain)
    connector_registry.register_client(
        name, TorriAppClient(bot_id, base_url=settings.TORRI_APP_URL, api_key=settings.ENGINE_API_KEY)
    )
    return name
