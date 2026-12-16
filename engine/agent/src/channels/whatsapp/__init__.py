"""WhatsApp provider: a backend-neutral adapter over pluggable transports."""

from src.channels.whatsapp.adapter import WhatsAppAdapter
from src.channels.whatsapp.transport import (
    InboundChoice,
    InboundMessage,
    PairingChallenge,
    WhatsAppCredential,
    WhatsAppIdentity,
    WhatsAppTransport,
    WhatsAppTransportError,
)
from src.channels.whatsapp.waha import WahaTransport

__all__ = [
    "InboundChoice",
    "InboundMessage",
    "PairingChallenge",
    "WahaTransport",
    "WhatsAppAdapter",
    "WhatsAppCredential",
    "WhatsAppIdentity",
    "WhatsAppTransport",
    "WhatsAppTransportError",
]
