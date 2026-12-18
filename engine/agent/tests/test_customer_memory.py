"""Customer memory read side: conversation links, notes, timeline, brief, agent tools."""

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

import src.core.db as core_db
from src.core.observability import _trace_session_id
from src.models.base import Base
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
from src.models.customer import (
    FACT,
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.models.domain import Domain
from src.services import customer_capture
from src.services.customer_capture import (
    capture_app_turn,
    capture_channel_message,
    capture_tool_contact,
)
from src.services.customer_memory import add_note, build_brief, clean_message_text, timeline
from src.services.customers import delete_customer, undo_merge
from src.tools.customer_tools import (
    NO_CUSTOMER,
    NOT_VERIFIED,
    _get_customer_history,
    _remember_customer_fact,
)

T0 = datetime(2026, 12, 1, 10, 0)
WA = SimpleNamespace(provider="whatsapp", domain="gym")
JANE = SimpleNamespace(provider_user_id="919820000000", display_name="Jane")


@pytest.fixture
async def mk(monkeypatch):
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:", poolclass=StaticPool, connect_args={"check_same_thread": False}
    )
    tables = [
        Domain.__table__, Customer.__table__, CustomerIdentity.__table__, CustomerMergeLog.__table__,
        CustomerSession.__table__, CustomerNote.__table__, ChatSession.__table__, ChatMessage.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
    maker = async_sessionmaker(engine, expire_on_commit=False)
    async with maker() as s:
        s.add(Domain(id="d1", name="gym", external_bot_id="bot-1", created_by_user_id="owner"))
        await s.commit()
    monkeypatch.setattr(customer_capture, "get_sessionmaker", lambda: maker)
    monkeypatch.setattr(core_db, "get_sessionmaker", lambda: maker)
    yield maker
    await engine.dispose()


async def _say(mk, session_id, *pairs, at=T0):
    async with mk() as s:
        if await s.get(ChatSession, session_id) is None:
            s.add(ChatSession(id=session_id, user_id="u", domain="gym"))
        for i, (role, text) in enumerate(pairs):
            s.add(ChatMessage(session_id=session_id, role=role, text=text, created_at=at + timedelta(minutes=i)))
        await s.commit()


def test_clean_message_text_strips_engine_markers():
    assert clean_message_text("[channel: whatsapp]\nhi there") == "hi there"
    assert clean_message_text("handover...\n[Customer's new message]\nok 6pm") == "ok 6pm"


async def test_whatsapp_returning_customer_gets_brief_with_last_conversation(mk):
    await capture_channel_message(WA, JANE, "s1")
    await _say(mk, "s1", ("user", "[channel: whatsapp]\nDo you have yoga on Fridays?"), ("agent", "Yes, 6pm and 7pm."))
    async with mk() as s:
        assert await build_brief(s, "s1") is None  # nothing beyond this chat yet

    await capture_channel_message(WA, JANE, "s2")  # a week later, new conversation
    async with mk() as s:
        brief = await build_brief(s, "s2")
    assert brief is not None
    assert "Name: Jane" in brief and "1 earlier conversation (whatsapp)" in brief
    assert "phone 919820000000" in brief
    assert "Customer: Do you have yoga on Fridays?" in brief and "[channel:" not in brief
    assert "Agent: Yes, 6pm and 7pm." in brief


async def test_website_chat_never_gets_brief_or_history(mk):
    await capture_channel_message(WA, JANE, "s1")
    await _say(mk, "s1", ("user", "my card ends 4242"))
    # someone on the website types Jane's phone into a booking
    turn = {"threadId": "t9", "channel": "web", "verifiedPhone": ""}
    await capture_app_turn(domain_id="d1", channel="web", thread_id="t9", verified_phone="", session_id="w9")
    cid = await capture_tool_contact(
        bot_id="bot-1", tool="create_booking",
        args={"customerName": "X", "customerEmail": "x@x.com", "customerPhone": "919820000000",
              "serviceType": "Yoga", "dateTime": "2026-12-12T18:00:00"},
        session_id="w9", relayed=turn,
    )
    async with mk() as s:
        assert await build_brief(s, "w9") is None
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "w9"))).scalar_one()
        assert link.customer_id == cid and not link.trusted
    tok = _trace_session_id.set("w9")
    try:
        assert await _get_customer_history() == NOT_VERIFIED
    finally:
        _trace_session_id.reset(tok)

    # the booking note is on Jane's record, marked as coming from an unproven chat
    await capture_channel_message(WA, JANE, "s3")
    async with mk() as s:
        brief = await build_brief(s, "s3")
    assert "Booked Yoga for 2026-12-12 18:00 (from a chat that didn't prove who was writing)" in brief


async def test_app_whatsapp_qr_turn_is_trusted(mk):
    await capture_app_turn(domain_id="d1", channel="whatsapp-qr", thread_id="919820000000@c.us",
                           verified_phone="919820000000", session_id="q1")
    async with mk() as s:
        link = (await s.execute(select(CustomerSession))).scalar_one()
    assert link.trusted and link.channel == "whatsapp-qr"


async def test_agent_tools_save_fact_and_read_history(mk):
    await capture_channel_message(WA, JANE, "s1")
    await _say(mk, "s1", ("user", "I can only come after 6pm"), ("agent", "Noted!"))
    tok = _trace_session_id.set("s1")
    try:
        assert await _remember_customer_fact("Prefers appointments after 6pm") == "Saved."
        assert await _remember_customer_fact("prefers appointments after 6pm") == "Already saved; nothing new to add."
        history = await _get_customer_history()
    finally:
        _trace_session_id.reset(tok)
    assert history.startswith("Customer: Jane")
    assert "fact: Prefers appointments after 6pm" in history
    assert "Customer: I can only come after 6pm" in history
    async with mk() as s:
        assert len((await s.execute(select(CustomerNote))).scalars().all()) == 1

    tok = _trace_session_id.set("unknown-session")
    try:
        assert await _remember_customer_fact("Something") == NO_CUSTOMER
    finally:
        _trace_session_id.reset(tok)


async def test_timeline_merge_undo_and_delete_carry_sessions_and_notes(mk):
    # web visitor books with email, later WhatsApp lead with the same email + phone
    turn = {"threadId": "t1", "channel": "web", "verifiedPhone": ""}
    web = await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"email": "jane@x.com", "notes": "wants trial"},
        session_id="w1", relayed=turn,
    )
    wa = await capture_channel_message(WA, JANE, "s1")
    assert wa != web
    # on WhatsApp she gives the same email: one person
    merged = await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"email": "jane@x.com", "phone": "919820000000"}, session_id="s1"
    )
    assert merged in {web, wa}
    async with mk() as s:
        entries = await timeline(s, "d1", merged)
        kinds = [e["type"] for e in entries]
        assert "merge" in kinds and kinds.count("note") == 2
        links = (await s.execute(select(CustomerSession))).scalars().all()
        assert {link.customer_id for link in links} == {merged}

        log = (await s.execute(select(CustomerMergeLog))).scalars().one()
        await undo_merge(s, "d1", log.id)
        await s.commit()
        links = (await s.execute(select(CustomerSession).order_by(CustomerSession.session_id))).scalars().all()
        assert len({link.customer_id for link in links}) == 2

        assert await delete_customer(s, "d1", web)
        assert await delete_customer(s, "d1", wa)
        await s.commit()
        for model in (Customer, CustomerIdentity, CustomerSession, CustomerNote, CustomerMergeLog):
            assert (await s.execute(select(model))).scalars().all() == []


async def test_fact_list_is_capped(mk, monkeypatch):
    import src.services.customer_memory as cm

    monkeypatch.setattr(cm, "MAX_FACTS_PER_CUSTOMER", 3)
    cid = await capture_channel_message(WA, JANE, "s1")
    async with mk() as s:
        customer = await s.get(Customer, cid)
        for i in range(5):
            await add_note(s, customer, kind=FACT, text=f"fact number {i}", now=T0 + timedelta(minutes=i))
        await s.commit()
        texts = [n.text for n in (await s.execute(select(CustomerNote))).scalars().all()]
    assert sorted(texts) == ["fact number 2", "fact number 3", "fact number 4"]


async def test_name_only_lead_names_known_customer_but_never_creates_one(mk):
    cid = await capture_app_turn(
        domain_id="d1", channel="whatsapp-qr", thread_id="q1", verified_phone="919820000000", session_id="q1"
    )
    turn = {"threadId": "q1", "channel": "whatsapp-qr", "verifiedPhone": "919820000000"}
    assert await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"name": "Priya", "notes": "evenings only"}, session_id="q1", relayed=turn
    ) == cid
    async with mk() as s:
        customer = await s.get(Customer, cid)
        notes = (await s.execute(select(CustomerNote))).scalars().all()
    assert customer.display_name == "Priya"
    assert [(n.kind, n.text, n.verified) for n in notes] == [("lead", "Saved as a lead: evenings only", True)]

    web = {"threadId": "w1", "channel": "web", "verifiedPhone": ""}
    assert await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"name": "Someone"}, session_id="w1", relayed=web
    ) is None
    async with mk() as s:
        assert len((await s.execute(select(Customer))).scalars().all()) == 1


def test_parse_facts_is_tolerant():
    from src.services.customer_facts import parse_facts

    assert parse_facts('```json\n{"facts": ["Prefers evenings.", "Vegetarian."]}\n```') == ["Prefers evenings.", "Vegetarian."]
    assert parse_facts('{"facts": []}') == []
    assert parse_facts("no json here") == []
    assert parse_facts('{"facts": "oops"}') == []
    assert parse_facts('{"facts": ["a", "ok fact", 3, "x"]}') == ["ok fact"]
    assert len(parse_facts('{"facts": ["one fact", "two fact", "three fact", "four fact"]}')) == 3


async def test_auto_facts_only_on_proven_chats_and_without_repeats(mk, monkeypatch):
    from src.services import customer_facts

    seen = {}

    async def fake_extract(message, existing):
        seen["existing"] = list(existing)
        return "", ["Can only come after 6pm.", "Is vegetarian."]

    monkeypatch.setattr(customer_facts, "extract_profile", fake_extract)
    await capture_channel_message(WA, JANE, "s1")
    async with mk() as s:
        assert await customer_facts.save_facts_from_message(s, "s1", "hi") == []  # too short
        saved = await customer_facts.save_facts_from_message(
            s, "s1", "[channel: whatsapp]\nI can only come after 6pm and I'm vegetarian"
        )
        assert saved == ["Can only come after 6pm.", "Is vegetarian."]
        await customer_facts.save_facts_from_message(s, "s1", "again: after 6pm only, vegetarian")
        assert sorted(seen["existing"]) == ["Can only come after 6pm.", "Is vegetarian."]
        notes = (await s.execute(select(CustomerNote))).scalars().all()
        assert len(notes) == 2 and {n.source for n in notes} == {"auto"} and all(n.verified for n in notes)

    # website chat: saved, but marked unconfirmed (anyone can type anyone's number there)
    await capture_app_turn(domain_id="d1", channel="web", thread_id="w1", verified_phone="", session_id="w1")
    await capture_tool_contact(
        bot_id="bot-1", tool="save_lead", args={"phone": "919820000000"}, session_id="w1",
        relayed={"threadId": "w1", "channel": "web", "verifiedPhone": ""},
    )

    async def nut_extract(message, existing):
        return "", ["Is allergic to nuts."]

    monkeypatch.setattr(customer_facts, "extract_profile", nut_extract)
    async with mk() as s:
        assert await customer_facts.save_facts_from_message(s, "w1", "I am allergic to nuts, remember it") == [
            "Is allergic to nuts."
        ]
        nut = (await s.execute(select(CustomerNote).where(CustomerNote.text == "Is allergic to nuts."))).scalar_one()
        assert not nut.verified


async def test_name_given_in_chat_fills_a_blank_customer_name_only(mk, monkeypatch):
    from src.services import customer_facts

    names = iter(["Ravi QA", "Someone Else"])

    async def fake_profile(message, existing):
        return next(names), []

    monkeypatch.setattr(customer_facts, "extract_profile", fake_profile)
    await capture_channel_message(WA, JANE, "s9")  # known customer (by WhatsApp number)
    async with mk() as s:
        cust = (await s.execute(select(Customer))).scalar_one()
        cust.display_name = ""
        await s.commit()
    async with mk() as s:
        await customer_facts.save_facts_from_message(s, "s9", "Hi, I'm Ravi QA, looking for a 1BHK")
    async with mk() as s:
        assert (await s.execute(select(Customer))).scalar_one().display_name == "Ravi QA"
    async with mk() as s:  # a later name never overwrites the one already set
        await customer_facts.save_facts_from_message(s, "s9", "This is Someone Else writing now")
    async with mk() as s:
        assert (await s.execute(select(Customer))).scalar_one().display_name == "Ravi QA"


async def test_contact_in_message_is_saved_even_when_agent_skipped_it(mk, monkeypatch):
    from src.services import customer_facts

    async def fake_profile(message, existing):
        return "Asha Rao", ["Uses a wheelchair."]

    monkeypatch.setattr(customer_facts, "extract_profile", fake_profile)
    await _say(mk, "w5", ("user", "Hi I'm Asha Rao, +91 98200 55555, I use a wheelchair"))
    async with mk() as s:
        saved = await customer_facts.save_facts_from_message(s, "w5", "Hi I'm Asha Rao, +91 98200 55555, I use a wheelchair")
        assert saved == ["Uses a wheelchair."]
        cust = (await s.execute(select(Customer))).scalar_one()
        assert cust.display_name == "Asha Rao"
        ident = (await s.execute(select(CustomerIdentity))).scalar_one()
        assert ident.value == "919820055555" and not ident.verified
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "w5"))).scalar_one()
        assert not link.trusted


async def test_backstop_also_saves_the_lead_in_the_torri_app(mk, monkeypatch):
    from src.connectors.registry import connector_registry
    from src.connectors.torri_app import TorriAppClient
    from src.services import customer_facts

    async def fake_profile(message, existing):
        return "Ravi Shah", []

    calls: list[tuple[str, dict]] = []
    client = TorriAppClient("bot-1", base_url="http://app.test", api_key="k")

    async def fake_call(name, arguments=None, **_):
        calls.append((name, dict(arguments or {})))
        return {"content": [{"type": "text", "text": "saved"}]}

    monkeypatch.setattr(client, "call_tool", fake_call)
    monkeypatch.setattr(connector_registry, "resolve", lambda name: client)
    monkeypatch.setattr(customer_facts, "extract_profile", fake_profile)
    msg = "Ravi Shah here, ravi.shah@example.com, 98200 77777"
    await _say(mk, "w7", ("user", msg))
    async with mk() as s:
        await customer_facts.save_facts_from_message(s, "w7", msg)
        assert (await s.execute(select(Customer))).scalar_one().display_name == "Ravi Shah"
    assert calls == [
        ("save_lead", {"email": "ravi.shah@example.com", "phone": "98200 77777", "name": "Ravi Shah"})
    ]


async def test_no_contact_and_no_customer_saves_nothing(mk, monkeypatch):
    from src.services import customer_facts

    async def boom(message, existing):
        raise AssertionError("must not call the model")

    monkeypatch.setattr(customer_facts, "extract_profile", boom)
    await _say(mk, "w6", ("user", "I'm vegetarian and I hate stairs"))
    async with mk() as s:
        assert await customer_facts.save_facts_from_message(s, "w6", "I'm vegetarian and I hate stairs") == []


def test_contacts_in_text_and_nudge():
    from src.services.customer_facts import contact_nudge, contacts_in

    found = contacts_in("call +91 98200 00000 or mail a.b@example.com; order 12, year 2026")
    assert [(i.kind, i.value) for i in found] == [("email", "a.b@example.com"), ("phone", "+91 98200 00000")]
    assert contacts_in("I have 2 dogs and 3 cats") == []
    assert contact_nudge("concierge-bot", "my number is 9820000000")
    assert contact_nudge("concierge-bot", "hello there") is None
    assert contact_nudge("gym", "my number is 9820000000") is None  # only concierge agents


def test_fact_rules_reject_meta_and_catch_rewordings():
    from types import SimpleNamespace as NS

    from src.services.fact_review import DUPLICATE, REJECT, canonical, rule_review

    assert canonical("Kabir QAplgc5 prefers Saturdays.", "Kabir QAplgc5") == "Prefers Saturdays."
    assert canonical("Customer is interested in renting.") == "Interested in renting."
    assert rule_review("Kabir QAplgc4 is a returning customer.", [], "Kabir QAplgc4").action == REJECT
    assert rule_review("Booked a viewing for Saturday.", []).action == REJECT
    assert rule_review("Booked a trip to Bali in March.", []) is None  # personal context: ask the model
    saved = [NS(text="Interested in renting.")]
    assert rule_review("Customer is interested in renting.", saved).action == DUPLICATE
    assert rule_review("Allergic to cats.", saved) is None


async def test_fact_review_model_replaces_and_rejects(mk, monkeypatch):
    from src.services import fact_review

    await capture_channel_message(WA, JANE, "s9")
    await _say(mk, "s9", ("user", "hi"))

    async def judge(fact, existing):
        if "evenings" in fact:
            return fact_review.Review(fact_review.REPLACE, existing[0], "test")
        if "Saturday at 11am" in fact:
            return fact_review.Review(fact_review.REJECT)
        return fact_review.Review(fact_review.NEW)

    monkeypatch.setattr(fact_review, "model_review", judge)
    tok = _trace_session_id.set("s9")
    try:
        assert await _remember_customer_fact("Prefers morning viewings.") == "Saved."
        assert (await _remember_customer_fact("Prefers evenings after 6pm now.")).startswith("Saved (replaced")
        assert (await _remember_customer_fact("Wants a viewing on Saturday at 11am.")).startswith("NOT SAVED")
        assert (await _remember_customer_fact("Jane is a returning customer.")).startswith("NOT SAVED")
    finally:
        _trace_session_id.reset(tok)
    async with mk() as s:
        facts = [n.text for n in (await s.execute(select(CustomerNote).where(CustomerNote.kind == FACT))).scalars()]
    assert facts == ["Prefers evenings after 6pm now."]


async def test_fact_review_survives_model_failure(mk, monkeypatch):
    from src.services import fact_review

    await capture_channel_message(WA, JANE, "s10")
    await _say(mk, "s10", ("user", "hi"))

    async def broken(fact, existing):
        raise RuntimeError("model down")

    monkeypatch.setattr(fact_review, "model_review", broken)
    tok = _trace_session_id.set("s10")
    try:
        assert await _remember_customer_fact("Allergic to cats.") == "Saved."
    finally:
        _trace_session_id.reset(tok)


async def test_quiet_conversations_get_one_summary_and_open_items(mk, monkeypatch):
    from src.models.customer import OPEN_ITEM
    from src.services import conversation_summary as cs

    prompts: list[str] = []

    async def model(prompt):
        prompts.append(prompt)
        if len(prompts) == 1:
            return {"summary": "Asked for a quote on a 2-bedroom rental; owner to send it.",
                    "open_items": ["Send a quote for the 2-bedroom rental."], "resolved": []}
        return {"summary": "Received the quote and booked a viewing.", "open_items": [], "resolved": [1]}

    monkeypatch.setattr(cs, "_ask_model", model)
    await capture_channel_message(WA, JANE, "q1")
    await _say(mk, "q1", ("user", "Can you send me a quote for the 2-bedroom?"), ("agent", "The owner will send it."))

    assert await cs.sweep(idle_minutes=0) == 1
    assert await cs.sweep(idle_minutes=0) == 0  # nothing new: not summarised twice
    async with mk() as s:
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "q1"))).scalar_one()
        assert link.summary.startswith("Asked for a quote")
        items = (await s.execute(select(CustomerNote).where(CustomerNote.kind == OPEN_ITEM))).scalars().all()
        assert [i.text for i in items] == ["Send a quote for the 2-bedroom rental."] and items[0].resolved_at is None

    # A later conversation settles it: the open item is closed, the new one is summarised.
    await capture_channel_message(WA, JANE, "q2")
    await _say(mk, "q2", ("user", "Got the quote, thanks. Book the viewing."), at=T0 + timedelta(days=1))
    assert await cs.sweep(idle_minutes=0) == 1
    assert "1. Send a quote" in prompts[-1]
    async with mk() as s:
        item = (await s.execute(select(CustomerNote).where(CustomerNote.kind == OPEN_ITEM))).scalar_one()
        assert item.resolved_at is not None


async def test_continued_conversation_is_summarised_again(mk, monkeypatch):
    from src.services import conversation_summary as cs

    calls = []

    async def model(prompt):
        calls.append(prompt)
        return {"summary": f"Summary {len(calls)}.", "open_items": [], "resolved": []}

    monkeypatch.setattr(cs, "_ask_model", model)
    await capture_channel_message(WA, JANE, "q3")
    await _say(mk, "q3", ("user", "Do you open on Sundays?"))
    assert await cs.sweep(idle_minutes=0) == 1
    async with mk() as s:  # the customer writes again later in the same conversation
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "q3"))).scalar_one()
        link.summarized_upto = link.last_at - timedelta(hours=2)
        await s.commit()
    assert await cs.sweep(idle_minutes=0) == 1
    async with mk() as s:
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "q3"))).scalar_one()
        assert link.summary == "Summary 2."


async def test_brief_uses_summaries_and_open_items_within_budget(mk):
    from src.models.customer import BOOKING, OPEN_ITEM
    from src.services.customer_memory import MAX_BRIEF_CHARS

    await capture_channel_message(WA, JANE, "b1")
    await _say(mk, "b1", ("user", "hello"))
    await capture_channel_message(WA, JANE, "b2")
    async with mk() as s:
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "b1"))).scalar_one()
        link.summary = "Asked about the Park Street 2-bedroom; wanted a viewing."
        cust = (await s.execute(select(Customer))).scalar_one()
        await add_note(s, cust, kind=OPEN_ITEM, text="Confirm a viewing time for Park Street.", verified=True)
        await add_note(s, cust, kind=BOOKING, text="Booked viewing for 2026-12-20 14:00", verified=True)
        for i in range(40):
            await add_note(s, cust, kind=FACT, text=f"Fact number {i} " + "x" * 200, verified=True)
        await s.commit()
        brief = await build_brief(s, "b2")
    assert "Still open from earlier" in brief and "Confirm a viewing time for Park Street." in brief
    assert "Asked about the Park Street 2-bedroom" in brief
    assert "Last conversation" not in brief  # summarised, so no raw lines
    assert len(brief) <= MAX_BRIEF_CHARS


async def test_same_browser_gets_continuity_brief_without_personal_details(mk):
    from src.connectors.torri_app import _app_turn
    from src.models.customer import OPEN_ITEM

    web = {"threadId": "t1", "channel": "web", "verifiedPhone": "", "visitorId": "visitor-aaaaaaaaaaaa"}
    token = _app_turn.set(web)
    try:
        # Visit 1: the visitor leaves an email (untrusted), the chat is summarised later.
        await capture_app_turn(domain_id="d1", channel="web", thread_id="t1", verified_phone="",
                               session_id="w1", visitor_id="visitor-aaaaaaaaaaaa")
        cid = await capture_tool_contact(
            bot_id="bot-1", tool="save_lead", args={"name": "Asha", "email": "asha@example.com"},
            session_id="w1", relayed=web,
        )
    finally:
        _app_turn.reset(token)
    async with mk() as s:
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "w1"))).scalar_one()
        assert link.visitor == "visitor-aaaaaaaaaaaa" and link.trusted is False
        link.summary = "Asked about yoga classes for beginners; wants the evening timetable."
        s.add(CustomerNote(domain_id="d1", customer_id=cid, kind=OPEN_ITEM, text="Send the evening timetable",
                           source="summary", verified=False, session_id="w1", created_at=T0))
        s.add(CustomerNote(domain_id="d1", customer_id=cid, kind=FACT, text="Has a knee injury",
                           source="agent", verified=False, session_id="w1", created_at=T0))
        await s.commit()

    async with mk() as s:
        # Visit 2, same browser, new chat: continuity only.
        brief = await build_brief(s, "w2", "visitor-aaaaaaaaaaaa", "gym")
        assert brief and "same browser" in brief
        assert "evening timetable" in brief and "yoga classes" in brief
        assert "knee" not in brief and "asha@example.com" not in brief and "Asha" not in brief
        # Another browser, or no domain: nothing.
        assert await build_brief(s, "w3", "visitor-bbbbbbbbbbbb", "gym") is None
        assert await build_brief(s, "w2", "visitor-aaaaaaaaaaaa", "") is None


async def test_email_code_makes_website_chat_trusted_and_joins_whatsapp_customer(mk):
    # Known on WhatsApp with an email on file (from a booking).
    cid = await capture_channel_message(WA, JANE, "wa1")
    await capture_tool_contact(bot_id="bot-1", tool="create_booking",
                               args={"customerName": "Jane", "customerEmail": "jane@example.com"}, session_id="wa1")
    web = {"threadId": "t9", "channel": "web", "verifiedPhone": "", "visitorId": "visitor-cccccccccccc"}
    await capture_app_turn(domain_id="d1", channel="web", thread_id="t9", verified_phone="",
                           session_id="w9", visitor_id="visitor-cccccccccccc")
    async with mk() as s:
        assert (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "w9"))).scalar_one_or_none() is None

    got = await capture_tool_contact(bot_id="bot-1", tool="verify_email_code",
                                     args={"email": "Jane@Example.com", "code": "123456"},
                                     session_id="w9", relayed=web)
    assert got == cid
    async with mk() as s:
        link = (await s.execute(select(CustomerSession).where(CustomerSession.session_id == "w9"))).scalar_one()
        assert link.trusted is True and link.customer_id == cid
        email = (await s.execute(select(CustomerIdentity).where(CustomerIdentity.kind == "email"))).scalar_one()
        assert email.verified is True
