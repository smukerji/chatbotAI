"""Voice notes and photos become text before the agent sees them (HTTP is mocked)."""

import json

import httpx
import pytest

from src.channels.whatsapp import cloud_media
from src.channels.whatsapp.cloud_media import enrich_media_payload, media_kind

TOKEN = json.dumps({"transport": "cloud", "phone_number_id": "111", "access_token": "EAAtest"})


def _payload(kind: str, body: dict) -> dict:
    return {
        "object": "whatsapp_business_account",
        "entry": [{"id": "W", "changes": [{"field": "messages", "value": {
            "metadata": {"phone_number_id": "111"},
            "messages": [{"from": "911", "id": "m1", "type": kind, kind: body}],
        }}]}],
    }


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.fixture(autouse=True)
def _key(monkeypatch):
    monkeypatch.setattr(cloud_media, "_openai_key", lambda: "sk-test")


def _media_routes(request: httpx.Request, mime: str):
    if request.url.path.endswith("/MEDIA1"):
        assert request.headers["authorization"] == "Bearer EAAtest"
        return httpx.Response(200, json={"url": "https://lookaside.example/blob", "mime_type": mime, "file_size": 10})
    if request.url.host == "lookaside.example":
        return httpx.Response(200, content=b"bytes")
    return None


async def test_voice_note_becomes_transcript_text():
    def handler(request):
        if (r := _media_routes(request, "audio/ogg; codecs=opus")) is not None:
            return r
        assert request.url.path == "/v1/audio/transcriptions"
        return httpx.Response(200, json={"text": "Can I book a class for Friday?"})

    payload = _payload("audio", {"id": "MEDIA1", "voice": True})
    assert media_kind(payload) == "audio"
    out = await enrich_media_payload(payload, TOKEN, http=_client(handler))
    msg = out["entry"][0]["changes"][0]["value"]["messages"][0]
    assert msg["type"] == "text"
    assert msg["text"]["body"] == "[Voice note transcript]\nCan I book a class for Friday?"
    assert "audio" not in msg and msg["torri_media"]["kind"] == "audio"
    assert payload["entry"][0]["changes"][0]["value"]["messages"][0]["type"] == "audio"  # original untouched


async def test_photo_becomes_description_with_caption():
    def handler(request):
        if (r := _media_routes(request, "image/jpeg")) is not None:
            return r
        assert request.url.path == "/v1/chat/completions"
        return httpx.Response(200, json={"choices": [{"message": {"content": "A gym price list: Monthly $49."}}]})

    out = await enrich_media_payload(
        _payload("image", {"id": "MEDIA1", "caption": "is this still valid?"}), TOKEN, http=_client(handler)
    )
    body = out["entry"][0]["changes"][0]["value"]["messages"][0]["text"]["body"]
    assert body == "[Customer sent a photo]\nA gym price list: Monthly $49.\n[Caption]\nis this still valid?"


async def test_failures_return_none_so_caller_falls_back():
    out = await enrich_media_payload(
        _payload("image", {"id": "MEDIA1"}), TOKEN, http=_client(lambda r: httpx.Response(404))
    )
    assert out is None
    assert media_kind(_payload("video", {"id": "x"})) is None
    assert media_kind({"entry": []}) is None
