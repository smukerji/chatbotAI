"""WhatsApp Embedded Signup: code -> token -> lookup -> subscribe -> register -> save."""

import asyncio
import json

import httpx
import pytest
from cryptography.fernet import Fernet
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from src.channels.whatsapp import embedded_signup as es
from src.channels.whatsapp.transport import WhatsAppCredential
from src.core import config as cfg
from src.core.crypto import decrypt_credential
from src.models.channel import ChannelConnection

APP_ID, APP_SECRET = "1234567890", "app-secret-xyz"
WABA, PNID, BIZ = "524126980791429", "106540352242922", "2729063490586005"
TOKEN = "EAAB-business-token"


class _AsyncSession:
    """Just enough of AsyncSession over a sync in-memory SQLite session."""

    def __init__(self, sync: Session) -> None:
        self.sync = sync

    async def execute(self, stmt):
        return self.sync.execute(stmt)

    def add(self, obj):
        self.sync.add(obj)

    async def flush(self):
        self.sync.flush()


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setenv("SECURITY_CREDENTIAL_ENCRYPTION_KEY", Fernet.generate_key().decode())
    monkeypatch.setenv("WHATSAPP_CLOUD_APP_ID", APP_ID)
    monkeypatch.setenv("WHATSAPP_CLOUD_APP_SECRET", APP_SECRET)
    for fn in (cfg.get_security_settings, cfg.get_whatsapp_cloud_settings):
        fn.cache_clear()
    engine = create_engine("sqlite://")
    ChannelConnection.__table__.create(engine)
    with Session(engine) as sync:
        yield _AsyncSession(sync)
    for fn in (cfg.get_security_settings, cfg.get_whatsapp_cloud_settings):
        fn.cache_clear()


MISMATCH = {"error": {"message": "Error validating verification code. Please make sure your redirect_uri is "
                                  "identical to the one you used in the OAuth dialog request", "code": 100,
                       "error_subcode": 36008}}


def _meta(calls, *, fail_step: str | None = None, granted=(WABA,), numbers=(PNID,), bound_redirect=None,
          granular_wabas=True, biz_wabas=(), granular_biz=True):
    """Fake Graph API recording every call.

    ``bound_redirect``: the redirect_uri Meta tied the code to (None = exchange without one).
    ``granular_wabas=False``: debug_token leaves WABA ids out (Meta's behaviour since ~mid 2026).
    """

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.split("/", 2)[-1]  # drop /vXX.X
        calls.append((request.method, path, dict(request.url.params), request.headers.get("authorization"),
                      json.loads(request.content) if request.content else None))
        if path == "oauth/access_token":
            if fail_step == "token":
                return httpx.Response(400, json={"error": {"message": "Invalid verification code format.", "code": 100}})
            if request.url.params.get("redirect_uri") != bound_redirect:
                return httpx.Response(400, json=MISMATCH)
            return httpx.Response(200, json={"access_token": TOKEN, "token_type": "bearer"})
        if path == "debug_token":
            scopes = [{"scope": "business_management", "target_ids": [BIZ]}] if granular_biz else []
            if granular_wabas:
                scopes.append({"scope": "whatsapp_business_management", "target_ids": list(granted)})
            return httpx.Response(200, json={"data": {"is_valid": True, "granular_scopes": scopes,
                                                      "scopes": ["business_management", "whatsapp_business_management",
                                                                 "whatsapp_business_messaging"]}})
        if path == "me/businesses":
            return httpx.Response(200, json={"data": [{"id": BIZ}]})
        if path == f"{BIZ}/owned_whatsapp_business_accounts":
            return httpx.Response(200, json={"data": [{"id": w} for w in biz_wabas]})
        if path == f"{BIZ}/client_whatsapp_business_accounts":
            return httpx.Response(403, json={"error": {"message": "no permission", "code": 200}})
        if path == f"{WABA}/phone_numbers" and request.method == "GET":
            return httpx.Response(200, json={"data": [{"id": n, "display_phone_number": "+1"} for n in numbers]})
        if path == PNID and request.method == "GET":
            if fail_step == "lookup":
                return httpx.Response(403, json={"error": {"message": "no permission", "code": 200}})
            return httpx.Response(200, json={"display_phone_number": "+1 555-010-4455", "verified_name": "Peak Fitness",
                                             "quality_rating": "GREEN", "id": PNID})
        if path == f"{WABA}/subscribed_apps":
            return httpx.Response(200, json={"success": True})
        if path == f"{PNID}/register":
            return httpx.Response(200, json={"success": True})
        return httpx.Response(404, json={"error": {"message": "unexpected"}})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _run(coro):
    return asyncio.run(coro)


def test_full_signup_saves_encrypted_enabled_cloud_connection(db):
    calls = []
    conn = _run(es.complete_signup(db, domain="concierge-bot1", code="CODE123", waba_id=WABA,
                                   phone_number_id=PNID, business_id=BIZ, client=_meta(calls)))
    steps = [(m, p) for m, p, *_ in calls]
    assert steps == [("GET", "oauth/access_token"), ("GET", PNID), ("POST", f"{WABA}/subscribed_apps"),
                     ("POST", f"{PNID}/register")]
    # code exchanged with the app secret, server side; later calls use the business token
    assert calls[0][2] == {"client_id": APP_ID, "client_secret": APP_SECRET, "code": "CODE123"}
    assert all(c[3] == f"Bearer {TOKEN}" for c in calls[1:])
    pin = calls[3][4]["pin"]
    assert calls[3][4]["messaging_product"] == "whatsapp" and len(pin) == 6 and pin.isdigit()

    assert conn.enabled and conn.status == "connected" and conn.provider == "whatsapp"
    assert conn.provider_account_id == PNID  # shared webhook routes by this
    cred = WhatsAppCredential.from_token(decrypt_credential(conn.credential_encrypted))
    assert (cred.transport, cred.phone_number_id, cred.access_token, cred.pin) == ("cloud", PNID, TOKEN, pin)
    # nothing secret stored in plain columns
    plain = json.dumps(conn.provider_identity) + conn.display_name + conn.last_error
    assert TOKEN not in plain and pin not in plain and "CODE123" not in plain
    assert conn.provider_identity["waba_id"] == WABA and conn.provider_identity["phone"] == "+1 555-010-4455"
    assert es.describe(conn)["connected"] is True
    assert "access_token" not in json.dumps(es.describe(conn), default=str)


def test_bad_code_stops_before_anything_changes_on_meta(db):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="bad", waba_id=WABA, phone_number_id=PNID,
                                client=_meta(calls, fail_step="token")))
    assert err.value.step == "token_exchange" and "Invalid verification code" in err.value.message
    assert APP_SECRET not in err.value.message
    assert len(calls) == 1
    assert db.sync.execute(select(ChannelConnection)).first() is None


def test_token_that_does_not_control_the_number_is_refused_before_subscribe(db):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id=WABA, phone_number_id=PNID,
                                client=_meta(calls, fail_step="lookup")))
    assert err.value.step == "number_lookup"
    assert [p for _, p, *_ in calls] == ["oauth/access_token", PNID]  # no subscribe/register


def test_number_already_serving_another_bot_is_rejected_without_calling_meta(db):
    calls = []
    _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID, client=_meta(calls)))
    calls.clear()
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="bot-b", code="c", waba_id=WABA, phone_number_id=PNID,
                                client=_meta(calls)))
    assert err.value.status_code == 409 and calls == []


def test_reconnecting_same_bot_new_number_retires_old_one(db):
    calls = []
    first = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID,
                                    client=_meta(calls)))
    other_pnid = "999999999999"

    def handler(request):
        path = request.url.path.split("/", 2)[-1]
        if path == "oauth/access_token":
            return httpx.Response(200, json={"access_token": "tok2"})
        if path == other_pnid:
            return httpx.Response(200, json={"display_phone_number": "+1 555-000-0000"})
        return httpx.Response(200, json={"success": True})

    second = _run(es.complete_signup(db, domain="bot-a", code="c2", waba_id=WABA, phone_number_id=other_pnid,
                                     client=httpx.AsyncClient(transport=httpx.MockTransport(handler))))
    assert second.id != first.id and second.enabled
    assert first.status == "disconnected" and not first.enabled and first.provider_account_id is None


def test_invalid_ids_and_missing_config(db, monkeypatch):
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id="../me", phone_number_id=PNID))
    assert err.value.status_code == 422
    monkeypatch.setenv("WHATSAPP_CLOUD_APP_SECRET", "")
    cfg.get_whatsapp_cloud_settings.cache_clear()
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id=WABA, phone_number_id=PNID))
    assert err.value.status_code == 503


def test_missing_ids_are_found_from_what_the_customer_granted(db):
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id="", phone_number_id="",
                                   client=_meta(calls)))
    steps = [(m, p) for m, p, *_ in calls]
    assert steps == [("GET", "oauth/access_token"), ("GET", "debug_token"), ("GET", f"{WABA}/phone_numbers"),
                     ("GET", PNID), ("POST", f"{WABA}/subscribed_apps"), ("POST", f"{PNID}/register")]
    # debug_token is asked with the app token, about the customer's token
    assert calls[1][3] == f"Bearer {APP_ID}|{APP_SECRET}" and calls[1][2] == {"input_token": TOKEN}
    assert conn.provider_account_id == PNID and conn.provider_identity["waba_id"] == WABA
    assert conn.provider_identity["ids_from"] == "token"


def test_browser_waba_must_be_one_the_customer_shared(db):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id="111111111111", phone_number_id="",
                                client=_meta(calls)))
    assert err.value.status_code == 403 and err.value.step == "account_lookup"
    assert not any(p.endswith("subscribed_apps") or p.endswith("register") for _, p, *_ in calls)


@pytest.mark.parametrize(
    ("granted", "numbers", "step"),
    [((), (PNID,), "account_lookup"), ((WABA, "777777777777"), (PNID,), "account_lookup"),
     ((WABA,), (), "number_lookup"), ((WABA,), (PNID, "888888888888"), "number_lookup")],
)
def test_ambiguous_or_empty_discovery_asks_to_rerun_and_changes_nothing(db, granted, numbers, step):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id="", phone_number_id="",
                                client=_meta(calls, granted=granted, numbers=numbers)))
    assert err.value.step == step and err.value.status_code == 422 and "again" in err.value.message
    assert not any(m == "POST" for m, *_ in calls)
    assert db.sync.execute(select(ChannelConnection)).first() is None


def test_discovered_number_already_on_another_bot_is_refused(db):
    _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID, client=_meta([])))
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="bot-b", code="c", waba_id="", phone_number_id="", client=_meta(calls)))
    assert err.value.status_code == 409
    assert not any(m == "POST" for m, *_ in calls)


PAGE = "https://chatbot-ai-silk.vercel.app/chatbot/dashboard"


def _redirects_tried(calls):
    return [c[2].get("redirect_uri", "<none>") for c in calls if c[1] == "oauth/access_token"]


@pytest.mark.parametrize(
    ("bound", "tried"),
    [("", ["<none>", ""]),
     (f"{PAGE}?chatbot=abc", ["<none>", "", f"{PAGE}?chatbot=abc"]),
     (PAGE, ["<none>", "", f"{PAGE}?chatbot=abc", PAGE]),
     ("https://chatbot-ai-silk.vercel.app/", ["<none>", "", f"{PAGE}?chatbot=abc", PAGE,
                                              "https://chatbot-ai-silk.vercel.app/"])],
)
def test_code_tied_to_a_hidden_redirect_uri_is_still_exchanged(db, bound, tried):
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID,
                                   page_url=f"{PAGE}?chatbot=abc#frag", client=_meta(calls, bound_redirect=bound)))
    assert _redirects_tried(calls) == tried  # fragment never sent, stops at the first match
    assert conn.enabled and conn.provider_account_id == PNID


def test_explicit_redirect_uri_from_our_own_dialog_is_tried_first_and_alone(db):
    callback = "https://chatbot-ai-silk.vercel.app/whatsapp/meta-callback"
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id="", phone_number_id="",
                                   redirect_uri=callback, client=_meta(calls, bound_redirect=callback)))
    assert _redirects_tried(calls) == [callback]
    assert conn.enabled and conn.provider_account_id == PNID


def test_strict_mode_191_on_page_url_moves_on_to_the_site_root(db):
    """Strict Mode: only the exact listed redirect URI (the site root) is allowed; others get 191."""
    root = "https://chatbot-ai-silk.vercel.app/"
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.split("/", 2)[-1]
        calls.append((request.method, path, dict(request.url.params)))
        if path == "oauth/access_token":
            redirect = request.url.params.get("redirect_uri")
            if redirect not in (None, "", root):
                return httpx.Response(400, json={"error": {"message": "Can't load URL", "code": 191}})
            if redirect != root:
                return httpx.Response(400, json=MISMATCH)
            return httpx.Response(200, json={"access_token": TOKEN})
        if path == PNID:
            return httpx.Response(200, json={"display_phone_number": "+1 555-010-4455"})
        return httpx.Response(200, json={"success": True})

    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID,
                                   page_url=f"{PAGE}?chatbot=abc",
                                   client=httpx.AsyncClient(transport=httpx.MockTransport(handler))))
    tried = [c[2].get("redirect_uri", "<none>") for c in calls if c[1] == "oauth/access_token"]
    assert tried == ["<none>", "", f"{PAGE}?chatbot=abc", PAGE, root]
    assert conn.enabled


def test_redirect_mismatch_on_every_form_reports_metas_error_and_changes_nothing(db):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id=WABA, phone_number_id=PNID, page_url=PAGE,
                                client=_meta(calls, bound_redirect="https://elsewhere.example/")))
    assert err.value.step == "token_exchange" and err.value.meta_subcode == 36008
    assert "redirect_uri" in err.value.message
    assert all(p == "oauth/access_token" for _, p, *_ in calls) and len(calls) == 4  # none, "", page, root
    assert db.sync.execute(select(ChannelConnection)).first() is None


def test_wabas_found_through_the_shared_business_when_debug_token_omits_them(db):
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id="", phone_number_id="",
                                   client=_meta(calls, granular_wabas=False, biz_wabas=(WABA,))))
    paths = [p for _, p, *_ in calls]
    assert f"{BIZ}/owned_whatsapp_business_accounts" in paths
    assert conn.provider_account_id == PNID and conn.provider_identity["waba_id"] == WABA


def test_wabas_found_through_me_businesses_when_no_business_is_granted(db):
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id="", phone_number_id="",
                                   client=_meta(calls, granular_wabas=False, granular_biz=False, biz_wabas=(WABA,))))
    paths = [p for _, p, *_ in calls]
    assert "me/businesses" in paths and f"{BIZ}/owned_whatsapp_business_accounts" in paths
    assert conn.provider_account_id == PNID


def test_no_waba_anywhere_asks_to_rerun(db):
    calls = []
    with pytest.raises(es.EmbeddedSignupError) as err:
        _run(es.complete_signup(db, domain="d", code="c", waba_id="", phone_number_id="",
                                client=_meta(calls, granular_wabas=False, biz_wabas=())))
    assert err.value.step == "account_lookup" and err.value.status_code == 422
    assert not any(m == "POST" for m, *_ in calls)


def test_disconnect_unsubscribes_and_wipes_credential(db):
    calls = []
    conn = _run(es.complete_signup(db, domain="bot-a", code="c", waba_id=WABA, phone_number_id=PNID,
                                   client=_meta(calls)))
    calls.clear()
    assert _run(es.disconnect(db, domain="bot-a", client=_meta(calls))) is True
    assert calls[0][:2] == ("DELETE", f"{WABA}/subscribed_apps")
    assert not conn.enabled and conn.status == "disconnected" and conn.provider_account_id is None
    assert decrypt_credential(conn.credential_encrypted) == ""
    assert es.describe(None) == {"connected": False}
