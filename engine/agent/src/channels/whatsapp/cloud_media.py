"""Turn WhatsApp voice notes and photos into text the agent can read.

Meta delivers media as an id. We fetch it with the business's access token, then:
- voice notes / audio  -> speech-to-text transcript
- images / stickers    -> a short description plus any readable text (OCR)

The event payload is rewritten into a plain text message, so the rest of the channel
pipeline (bursts, STOP handling, agent turn, history) is unchanged. Media bytes are
never stored; only the resulting text is kept in the conversation.
"""

from __future__ import annotations

import base64
import copy
from typing import Any

import httpx
import structlog

from src.channels.whatsapp.transport import WhatsAppCredential
from src.core.config import get_llm_settings, get_whatsapp_cloud_settings

log = structlog.get_logger(__name__)

MAX_MEDIA_BYTES = 16 * 1024 * 1024
OPENAI_BASE = "https://api.openai.com/v1"
TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe"
VISION_MODEL = "gpt-4.1-mini"
_AUDIO_KINDS = {"audio", "voice"}
_IMAGE_KINDS = {"image", "sticker"}
_IMAGE_PROMPT = (
    "A customer sent this image to a business's WhatsApp assistant. In 2-4 sentences, "
    "describe what it shows that matters for helping them, and copy any readable text "
    "exactly (prices, dates, names, error messages). Do not guess identities of people."
)


class MediaUnavailable(Exception):
    """The media could not be fetched or understood; caller falls back politely."""


def _message(payload: dict[str, Any]) -> dict[str, Any] | None:
    try:
        message = payload["entry"][0]["changes"][0]["value"]["messages"][0]
    except (KeyError, IndexError, TypeError):
        return None
    return message if isinstance(message, dict) else None


def media_kind(payload: dict[str, Any]) -> str | None:
    message = _message(payload)
    kind = str((message or {}).get("type") or "")
    return kind if kind in _AUDIO_KINDS | _IMAGE_KINDS else None


async def enrich_media_payload(
    payload: dict[str, Any], credential_token: str, *, http: httpx.AsyncClient | None = None
) -> dict[str, Any] | None:
    """Return a copy of ``payload`` rewritten as a text message, or ``None`` when it is
    not understandable media (the caller keeps the original payload)."""
    kind = media_kind(payload)
    if kind is None:
        return None
    message = _message(payload) or {}
    media = message.get(kind) or {}
    media_id = str(media.get("id") or "")
    caption = str(media.get("caption") or "").strip()
    credential = WhatsAppCredential.from_token(credential_token)
    if not media_id or credential.transport != "cloud" or not credential.access_token:
        return None
    own_client = http is None
    client = http or httpx.AsyncClient(timeout=60)
    try:
        data, mime = await _download(client, credential.access_token, media_id)
        if kind in _AUDIO_KINDS:
            transcript = await _transcribe(client, data, mime)
            text = f"[Voice note transcript]\n{transcript}" if transcript else ""
        else:
            description = await _describe(client, data, mime)
            text = f"[Customer sent a photo]\n{description}"
            if caption:
                text += f"\n[Caption]\n{caption}"
    except MediaUnavailable as exc:
        log.info("whatsapp_media_unavailable", kind=kind, reason=str(exc)[:200])
        return None
    finally:
        if own_client:
            await client.aclose()
    if not text.strip():
        return None
    rewritten = copy.deepcopy(payload)
    target = rewritten["entry"][0]["changes"][0]["value"]["messages"][0]
    target.pop(kind, None)
    target["type"] = "text"
    target["text"] = {"body": text}
    target["torri_media"] = {"kind": kind, "mime_type": mime}
    return rewritten


async def _download(client: httpx.AsyncClient, token: str, media_id: str) -> tuple[bytes, str]:
    settings = get_whatsapp_cloud_settings()
    headers = {"Authorization": f"Bearer {token}"}
    meta = await client.get(
        f"{settings.GRAPH_BASE_URL.rstrip('/')}/{settings.GRAPH_API_VERSION}/{media_id}",
        headers=headers,
    )
    if meta.status_code != 200:
        raise MediaUnavailable(f"media lookup HTTP {meta.status_code}")
    info = meta.json()
    url, mime = str(info.get("url") or ""), str(info.get("mime_type") or "")
    if int(info.get("file_size") or 0) > MAX_MEDIA_BYTES:
        raise MediaUnavailable("media too large")
    if not url:
        raise MediaUnavailable("media url missing")
    blob = await client.get(url, headers=headers)
    if blob.status_code != 200:
        raise MediaUnavailable(f"media download HTTP {blob.status_code}")
    if len(blob.content) > MAX_MEDIA_BYTES:
        raise MediaUnavailable("media too large")
    return blob.content, mime or blob.headers.get("content-type", "application/octet-stream")


def _openai_key() -> str:
    key = get_llm_settings().OPENAI_API_KEY or ""
    if hasattr(key, "get_secret_value"):
        key = key.get_secret_value()
    if not key:
        raise MediaUnavailable("no speech/vision provider key configured")
    return str(key)


async def _transcribe(client: httpx.AsyncClient, data: bytes, mime: str) -> str:
    ext = {"audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr"}
    filename = "voice." + ext.get(mime.split(";")[0].strip(), "ogg")
    response = await client.post(
        f"{OPENAI_BASE}/audio/transcriptions",
        headers={"Authorization": f"Bearer {_openai_key()}"},
        data={"model": TRANSCRIBE_MODEL},
        files={"file": (filename, data, mime.split(";")[0] or "audio/ogg")},
    )
    if response.status_code != 200:
        raise MediaUnavailable(f"transcription HTTP {response.status_code}")
    return str(response.json().get("text") or "").strip()


async def _describe(client: httpx.AsyncClient, data: bytes, mime: str) -> str:
    image_url = f"data:{mime or 'image/jpeg'};base64,{base64.b64encode(data).decode()}"
    response = await client.post(
        f"{OPENAI_BASE}/chat/completions",
        headers={"Authorization": f"Bearer {_openai_key()}"},
        json={
            "model": VISION_MODEL,
            "max_tokens": 300,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": _IMAGE_PROMPT},
                        {"type": "image_url", "image_url": {"url": image_url}},
                    ],
                }
            ],
        },
    )
    if response.status_code != 200:
        raise MediaUnavailable(f"vision HTTP {response.status_code}")
    choices = response.json().get("choices") or [{}]
    return str((choices[0].get("message") or {}).get("content") or "").strip()
