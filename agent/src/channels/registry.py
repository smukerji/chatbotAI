"""The small provider registry keeps channel orchestration provider-neutral."""

from __future__ import annotations

from typing import TYPE_CHECKING

from src.channels.telegram import TelegramAdapter
from src.channels.whatsapp import WahaTransport, WhatsAppAdapter
from src.channels.whatsapp.cloud import CloudTransport
from src.core.config import get_channel_settings, get_waha_settings, get_whatsapp_cloud_settings

if TYPE_CHECKING:
    from src.channels.providers import ChannelProviderAdapter


def _telegram_adapter() -> TelegramAdapter:
    return TelegramAdapter(rich_drafts_enabled=get_channel_settings().TELEGRAM_RICH_DRAFTS_ENABLED)


def _whatsapp_adapter() -> WhatsAppAdapter:
    """Build the WhatsApp adapter over every transport this deployment can use.

    A connection names its transport in its stored credential ("waha" for a
    QR-paired number, "cloud" for the official Meta Business Cloud API), so both
    run side by side without a flag day.
    """
    waha = get_waha_settings()
    cloud = get_whatsapp_cloud_settings()
    return WhatsAppAdapter(
        transports={
            "waha": WahaTransport(
                base_url=waha.base_url,
                api_key=waha.API_KEY,
                engine=waha.ENGINE,
                timeout_seconds=waha.REQUEST_TIMEOUT_SECONDS,
            ),
            "cloud": CloudTransport(
                api_version=cloud.GRAPH_API_VERSION,
                app_secret=cloud.APP_SECRET,
                base_url=cloud.GRAPH_BASE_URL,
                timeout_seconds=cloud.REQUEST_TIMEOUT_SECONDS,
            ),
        },
        poll_approvals_enabled=waha.ENABLE_POLL_APPROVALS,
    )


_PROVIDERS: dict[str, ChannelProviderAdapter] = {
    "telegram": _telegram_adapter(),
    "whatsapp": _whatsapp_adapter(),
}


def get_provider(name: str) -> ChannelProviderAdapter:
    try:
        return _PROVIDERS[name]
    except KeyError as exc:
        raise ValueError(f"unsupported channel provider {name!r}") from exc
