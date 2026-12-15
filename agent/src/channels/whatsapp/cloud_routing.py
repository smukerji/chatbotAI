"""Split one Meta webhook delivery into per-number pieces.

Meta sends every WhatsApp Business Account's events for an app to that app's single
callback URL. One delivery can hold several ``entry`` items (several accounts) and each
entry several ``changes`` (several numbers), so routing must read the phone number id
inside each change rather than trust the URL.

Each returned piece is re-wrapped as a one-entry, one-change payload so the existing
per-connection parsing (``CloudTransport.parse_message`` etc.) works unchanged.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class CloudPiece:
    phone_number_id: str
    payload: dict[str, Any]
    has_messages: bool
    has_statuses: bool


def _single_message(payload: Any) -> dict[str, Any] | None:
    try:
        message = payload["entry"][0]["changes"][0]["value"]["messages"][0]
    except (KeyError, IndexError, TypeError):
        return None
    return message if isinstance(message, dict) else None


def cloud_sender(payload: Any) -> str:
    """The customer's WhatsApp id for a one-message piece, or ``""``."""
    message = _single_message(payload)
    return str(message.get("from") or "") if message else ""


def cloud_text(payload: Any) -> str | None:
    """Body of a plain text piece; ``None`` for buttons, media, etc."""
    message = _single_message(payload)
    if not message or message.get("type") != "text":
        return None
    return str((message.get("text") or {}).get("body") or "")


def with_text(payload: dict[str, Any], text: str) -> dict[str, Any]:
    """A copy of a one-message text piece with its body replaced."""
    import copy

    updated = copy.deepcopy(payload)
    updated["entry"][0]["changes"][0]["value"]["messages"][0]["text"] = {"body": text}
    return updated


def split_cloud_payload(payload: dict[str, Any]) -> list[CloudPiece]:
    pieces: list[CloudPiece] = []
    if not isinstance(payload, dict) or payload.get("object") not in (None, "whatsapp_business_account"):
        return pieces
    for entry in payload.get("entry") or []:
        if not isinstance(entry, dict):
            continue
        for change in entry.get("changes") or []:
            if not isinstance(change, dict) or change.get("field") not in (None, "messages"):
                continue
            value = change.get("value") or {}
            if not isinstance(value, dict):
                continue
            phone_number_id = str((value.get("metadata") or {}).get("phone_number_id") or "")
            if not phone_number_id:
                continue
            messages = value.get("messages") or []
            # A change carries at most a handful of messages; give each its own piece so
            # each becomes its own queued event (the event id is the message id).
            for message in messages or [None]:
                piece_value = dict(value)
                if message is not None:
                    piece_value["messages"] = [message]
                pieces.append(
                    CloudPiece(
                        phone_number_id=phone_number_id,
                        payload={
                            "object": "whatsapp_business_account",
                            "entry": [
                                {
                                    "id": entry.get("id"),
                                    "changes": [{"field": "messages", "value": piece_value}],
                                }
                            ],
                        },
                        has_messages=message is not None,
                        has_statuses=bool(value.get("statuses")),
                    )
                )
    return pieces
