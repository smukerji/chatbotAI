"""Routing one Meta delivery to the right business's number."""

from src.channels.whatsapp.cloud_routing import split_cloud_payload


def _value(pnid: str, messages=None, statuses=None):
    value = {
        "messaging_product": "whatsapp",
        "metadata": {"display_phone_number": "15550000000", "phone_number_id": pnid},
    }
    if messages is not None:
        value["contacts"] = [{"profile": {"name": "A"}, "wa_id": "911"}]
        value["messages"] = messages
    if statuses is not None:
        value["statuses"] = statuses
    return value


def _msg(mid: str):
    return {"from": "911", "id": mid, "timestamp": "1", "type": "text", "text": {"body": "hi"}}


def test_two_businesses_in_one_delivery_are_split_by_number():
    payload = {
        "object": "whatsapp_business_account",
        "entry": [
            {"id": "WABA_A", "changes": [{"field": "messages", "value": _value("111", [_msg("m1")])}]},
            {"id": "WABA_B", "changes": [{"field": "messages", "value": _value("222", [_msg("m2")])}]},
        ],
    }
    pieces = split_cloud_payload(payload)
    assert [(p.phone_number_id, p.has_messages) for p in pieces] == [("111", True), ("222", True)]
    first = pieces[0].payload["entry"][0]["changes"][0]["value"]
    assert [m["id"] for m in first["messages"]] == ["m1"]
    assert first["metadata"]["phone_number_id"] == "111"


def test_several_messages_in_one_change_become_separate_pieces():
    payload = {
        "object": "whatsapp_business_account",
        "entry": [{"id": "W", "changes": [{"field": "messages", "value": _value("111", [_msg("a"), _msg("b")])}]}],
    }
    pieces = split_cloud_payload(payload)
    ids = [p.payload["entry"][0]["changes"][0]["value"]["messages"][0]["id"] for p in pieces]
    assert ids == ["a", "b"]


def test_receipts_only_are_marked_without_messages():
    payload = {
        "object": "whatsapp_business_account",
        "entry": [{"id": "W", "changes": [{"field": "messages", "value": _value("111", statuses=[{"id": "x", "status": "read"}])}]}],
    }
    pieces = split_cloud_payload(payload)
    assert len(pieces) == 1 and not pieces[0].has_messages and pieces[0].has_statuses


def test_non_whatsapp_or_malformed_payloads_yield_nothing():
    assert split_cloud_payload({"object": "page", "entry": []}) == []
    assert split_cloud_payload({"entry": [{"changes": [{"value": {"metadata": {}}}]}]}) == []
    assert split_cloud_payload("nope") == []  # type: ignore[arg-type]
    assert split_cloud_payload({"entry": [{"changes": [{"field": "account_update", "value": _value("1", [_msg("z")])}]}]}) == []


def test_burst_helpers_read_sender_and_text_and_replace_body():
    from src.channels.whatsapp.cloud_routing import cloud_sender, cloud_text, with_text

    payload = {
        "object": "whatsapp_business_account",
        "entry": [{"id": "W", "changes": [{"field": "messages", "value": _value("111", [_msg("a")])}]}],
    }
    piece = split_cloud_payload(payload)[0].payload
    assert cloud_sender(piece) == "911"
    assert cloud_text(piece) == "hi"
    merged = with_text(piece, "hi\nI want\nto book")
    assert cloud_text(merged) == "hi\nI want\nto book"
    assert cloud_text(piece) == "hi"  # original untouched
    button = {"entry": [{"changes": [{"value": {"messages": [{"from": "911", "type": "interactive"}]}}]}]}
    assert cloud_text(button) is None and cloud_sender(button) == "911"
    assert cloud_sender({}) == "" and cloud_text({}) is None
