"""Tests for the official Meta WhatsApp Cloud API transport. No network: httpx.MockTransport."""

from __future__ import annotations

import hashlib
import hmac
import json

import httpx
import pytest

from src.channels.whatsapp.cloud import CloudTransport
from src.channels.whatsapp.transport import WhatsAppCredential, WhatsAppTransportError

CRED = WhatsAppCredential(transport="cloud", phone_number_id="1112223334", access_token="TEST-TOKEN")


def _envelope(value: dict) -> dict:
    return {
        "object": "whatsapp_business_account",
        "entry": [
            {
                "id": "WABA_ID",
                "changes": [{"field": "messages", "value": value}],
            }
        ],
    }


def _meta(extra: dict) -> dict:
    return {
        "messaging_product": "whatsapp",
        "metadata": {"display_phone_number": "15550001111", "phone_number_id": "1112223334"},
        **extra,
    }


CONTACTS = [{"profile": {"name": "Ravi"}, "wa_id": "919800000001"}]

TEXT_EVENT = _envelope(
    _meta(
        {
            "contacts": CONTACTS,
            "messages": [
                {
                    "from": "919800000001",
                    "id": "wamid.TEXT1",
                    "timestamp": "1765000000",
                    "type": "text",
                    "text": {"body": "What are your hours on Sunday?"},
                }
            ],
        }
    )
)

IMAGE_EVENT = _envelope(
    _meta(
        {
            "contacts": CONTACTS,
            "messages": [
                {
                    "from": "919800000001",
                    "id": "wamid.IMG1",
                    "timestamp": "1765000001",
                    "type": "image",
                    "image": {"mime_type": "image/jpeg", "sha256": "x", "id": "MEDIA1"},
                }
            ],
        }
    )
)

BUTTON_EVENT = _envelope(
    _meta(
        {
            "contacts": CONTACTS,
            "messages": [
                {
                    "context": {"from": "15550001111", "id": "wamid.QUESTION1"},
                    "from": "919800000001",
                    "id": "wamid.TAP1",
                    "timestamp": "1765000002",
                    "type": "interactive",
                    "interactive": {
                        "type": "button_reply",
                        "button_reply": {"id": "choice:1", "title": "Approve"},
                    },
                }
            ],
        }
    )
)

STATUS_EVENT = _envelope(
    _meta(
        {
            "statuses": [
                {
                    "id": "wamid.OUT1",
                    "status": "delivered",
                    "timestamp": "1765000003",
                    "recipient_id": "919800000001",
                }
            ]
        }
    )
)


# ------------------------------------------------------------------ inbound parsing


def test_text_message_parses() -> None:
    t = CloudTransport()
    msg = t.parse_message(TEXT_EVENT)
    assert msg is not None
    assert msg.message_id == "wamid.TEXT1"
    assert msg.chat_id == msg.user_id == "919800000001"
    assert msg.display_name == "Ravi"
    assert msg.text == "What are your hours on Sunday?"
    assert msg.content_kind == ""
    assert t.event_id(TEXT_EVENT) == "wamid.TEXT1"
    assert t.parse_choice(TEXT_EVENT) is None
    assert t.is_status_event(TEXT_EVENT) is False


def test_media_message_is_marked_unsupported() -> None:
    msg = CloudTransport().parse_message(IMAGE_EVENT)
    assert msg is not None
    assert msg.content_kind == "image"
    assert msg.text == ""


def test_button_reply_is_a_choice_not_a_message() -> None:
    t = CloudTransport()
    assert t.parse_message(BUTTON_EVENT) is None
    choice = t.parse_choice(BUTTON_EVENT)
    assert choice is not None
    assert choice.selected == "Approve"
    assert choice.choice_message_id == "wamid.QUESTION1"
    assert choice.chat_id == "919800000001"
    assert choice.timestamp == 1765000002
    assert choice.failed is False


def test_status_receipt_is_acked_and_dropped() -> None:
    t = CloudTransport()
    assert t.is_status_event(STATUS_EVENT) is True
    assert t.event_id(STATUS_EVENT) is None
    assert t.read_status(STATUS_EVENT) is None
    assert t.parse_message(STATUS_EVENT) is None
    assert t.parse_choice(STATUS_EVENT) is None


def test_garbage_payload_is_ignored() -> None:
    t = CloudTransport()
    for payload in ({}, {"entry": []}, {"entry": [{"changes": []}]}, {"entry": "x"}):
        assert t.parse_message(payload) is None
        assert t.event_id(payload) is None
        assert t.is_status_event(payload) is False


# ---------------------------------------------------------------- signature


def _sign(secret: str, body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def test_signature_valid_with_app_secret() -> None:
    body = json.dumps(TEXT_EVENT).encode()
    t = CloudTransport(app_secret="app-secret")
    assert t.verify_signature(body, {"X-Hub-Signature-256": _sign("app-secret", body)}, "")
    # Starlette lower-cases header names.
    assert t.verify_signature(body, {"x-hub-signature-256": _sign("app-secret", body)}, "")


def test_signature_rejects_wrong_secret_tampered_body_and_missing_header() -> None:
    body = json.dumps(TEXT_EVENT).encode()
    t = CloudTransport(app_secret="app-secret")
    assert not t.verify_signature(body, {"x-hub-signature-256": _sign("other", body)}, "")
    assert not t.verify_signature(
        body + b" ", {"x-hub-signature-256": _sign("app-secret", body)}, ""
    )
    assert not t.verify_signature(body, {}, "")
    assert not t.verify_signature(body, {"x-hub-signature-256": "deadbeef"}, "")


def test_signature_falls_back_to_connection_secret_and_fails_closed() -> None:
    body = b"{}"
    assert CloudTransport().verify_signature(body, {"x-hub-signature-256": _sign("s", body)}, "s")
    assert not CloudTransport().verify_signature(
        body, {"x-hub-signature-256": _sign("", body)}, ""
    )


# ------------------------------------------------------------------ outbound


def _transport_with(handler) -> tuple[CloudTransport, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(record))
    return CloudTransport(api_version="v21.0", http_client=client), seen


def _ok(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json={"messaging_product": "whatsapp", "messages": [{"id": "wamid.OUT"}]})


async def test_send_text_posts_graph_messages() -> None:
    t, seen = _transport_with(_ok)
    message_id = await t.send_text(CRED, "919800000001@c.us", "Open 8am-8pm", reply_to="wamid.TEXT1")
    assert message_id == "wamid.OUT"
    req = seen[0]
    assert req.method == "POST"
    assert str(req.url) == "https://graph.facebook.com/v21.0/1112223334/messages"
    assert req.headers["authorization"] == "Bearer TEST-TOKEN"
    body = json.loads(req.content)
    assert body["to"] == "919800000001"
    assert body["type"] == "text"
    assert body["text"]["body"] == "Open 8am-8pm"
    assert body["context"] == {"message_id": "wamid.TEXT1"}


async def test_send_choice_uses_buttons_up_to_three() -> None:
    t, seen = _transport_with(_ok)
    await t.send_choice(CRED, "919800000001", "Book this slot?", ["Approve", "A very long reject label"])
    body = json.loads(seen[0].content)
    assert body["type"] == "interactive"
    buttons = body["interactive"]["action"]["buttons"]
    assert [b["reply"]["title"] for b in buttons] == ["Approve", "A very long reject l"]
    assert all(len(b["reply"]["title"]) <= 20 for b in buttons)


async def test_send_choice_falls_back_to_numbered_text_above_three() -> None:
    t, seen = _transport_with(_ok)
    await t.send_choice(CRED, "919800000001", "Pick a class", ["Yoga", "HIIT", "Spin", "Boxing"])
    body = json.loads(seen[0].content)
    assert body["type"] == "text"
    assert "4. Boxing" in body["text"]["body"]


async def test_send_template() -> None:
    t, seen = _transport_with(_ok)
    await t.send_template(CRED, "919800000001", "hello_world")
    body = json.loads(seen[0].content)
    assert body["type"] == "template"
    assert body["template"] == {"name": "hello_world", "language": {"code": "en_US"}}


async def test_describe_reads_phone_number() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert request.url.params["fields"] == "display_phone_number,verified_name"
        return httpx.Response(
            200, json={"display_phone_number": "+1 555-000-1111", "verified_name": "Test Number"}
        )

    t, _ = _transport_with(handler)
    identity = await t.describe(CRED)
    assert identity.status == "connected"
    assert identity.wa_id == "15550001111"
    assert identity.push_name == "Test Number"


async def test_meta_error_never_leaks_token() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={
                "error": {
                    "message": "(#131030) Recipient phone number not in allowed list",
                    "code": 131030,
                }
            },
        )

    t, _ = _transport_with(handler)
    with pytest.raises(WhatsAppTransportError) as info:
        await t.send_text(CRED, "919800000001", "hi")
    assert info.value.status_code == 400
    assert "131030" in str(info.value)
    assert "TEST-TOKEN" not in str(info.value)
    assert "TEST-TOKEN" not in info.value.detail


async def test_missing_credential_is_rejected_before_network() -> None:
    t, seen = _transport_with(_ok)
    with pytest.raises(WhatsAppTransportError):
        await t.send_text(WhatsAppCredential(transport="cloud"), "919800000001", "hi")
    assert seen == []


async def test_pairing_is_not_needed() -> None:
    t = CloudTransport()
    assert (await t.pairing_challenge(CRED)).status == "connected"
    assert (await t.request_pairing_code(CRED, "123")).status == "connected"
    await t.teardown(CRED, logout=True)
    await t.set_typing(CRED, "919800000001", on=True)
