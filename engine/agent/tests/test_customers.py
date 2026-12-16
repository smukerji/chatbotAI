"""Customer memory: matching, merging, undo and deletion (in-memory SQLite)."""

from datetime import datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from src.models.base import Base
from src.models.customer import (
    Customer,
    CustomerIdentity,
    CustomerMergeLog,
    CustomerNote,
    CustomerSession,
)
from src.models.domain import Domain
from src.services.customers import (
    CHANNEL,
    EMAIL,
    PHONE,
    CustomerError,
    Identity,
    channel_key,
    delete_customer,
    get_customer,
    identities_of,
    normalize_email,
    normalize_phone,
    resolve_customer,
    undo_merge,
)

T0 = datetime(2026, 12, 14, 10, 0)


@pytest.fixture
async def session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    tables = [
        Domain.__table__, Customer.__table__, CustomerIdentity.__table__, CustomerMergeLog.__table__,
        CustomerSession.__table__, CustomerNote.__table__,
    ]
    async with engine.begin() as conn:
        await conn.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
    maker = async_sessionmaker(engine, expire_on_commit=False)
    async with maker() as s:
        for name in ("gym", "salon"):
            s.add(Domain(id=name, name=name, created_by_user_id="owner"))
        await s.commit()
        yield s
    await engine.dispose()


async def _live_customers(s, domain):
    return (
        await s.execute(select(Customer).where(Customer.domain_id == domain, Customer.merged_into_id.is_(None)))
    ).scalars().all()


def test_normalizers():
    assert normalize_phone("+91 98200 00000") == "919820000000"
    assert normalize_phone("0091-9820000000") == "919820000000"
    assert normalize_phone("9820000000", "91") == "919820000000"
    assert normalize_phone("9820000000") == "9820000000"
    assert normalize_phone("09820000000") == "9820000000"
    assert normalize_phone("12345") is None
    assert normalize_email("  Jane.Doe@Example.COM ") == "jane.doe@example.com"
    assert normalize_email("not-an-email") is None
    assert channel_key("Web", " thread-1 ") == "web:thread-1"
    assert channel_key("web", "") is None


async def test_no_usable_identity_returns_none(session):
    assert await resolve_customer(session, "gym", [Identity(PHONE, "12")]) is None
    assert await _live_customers(session, "gym") == []


async def test_same_phone_is_same_customer_and_name_is_kept(session):
    a = await resolve_customer(session, "gym", [Identity(PHONE, "+91 98200 00000", "lead_form")], display_name="Jane", now=T0)
    b = await resolve_customer(
        session, "gym", [Identity(PHONE, "919820000000", "whatsapp", verified=True)], display_name="J", now=T0 + timedelta(days=2)
    )
    assert a.id == b.id
    assert b.display_name == "Jane"  # first known name is not overwritten
    assert b.last_seen_at == T0 + timedelta(days=2)
    (ident,) = await identities_of(session, a.id)
    assert ident.verified  # a WhatsApp message proves the number


async def test_phone_with_or_without_country_code_or_trunk_zero_is_one_customer(session):
    a = await resolve_customer(session, "gym", [Identity(PHONE, "+91 98200 11111")], display_name="Dev", now=T0)
    b = await resolve_customer(session, "gym", [Identity(PHONE, "098200 11111")], now=T0)
    c = await resolve_customer(session, "gym", [Identity(PHONE, "9820011111")], now=T0)
    assert a.id == b.id == c.id
    (ident,) = await identities_of(session, a.id)
    assert ident.value == "919820011111"  # stored once, in the form with the country code


async def test_local_number_first_then_full_number_is_one_customer(session):
    a = await resolve_customer(session, "gym", [Identity(PHONE, "9820022222")], display_name="Eve", now=T0)
    b = await resolve_customer(session, "gym", [Identity(PHONE, "+91 98200 22222")], now=T0)
    assert a.id == b.id


async def test_phone_match_is_per_bot(session):
    a = await resolve_customer(session, "gym", [Identity(PHONE, "+91 98200 33333")], now=T0)
    b = await resolve_customer(session, "spa", [Identity(PHONE, "9820033333")], now=T0)
    assert a.id != b.id


async def test_email_is_case_insensitive(session):
    a = await resolve_customer(session, "gym", [Identity(EMAIL, "Jane@Example.com")])
    b = await resolve_customer(session, "gym", [Identity(EMAIL, "jane@example.COM")])
    assert a.id == b.id


async def test_anonymous_visitor_stays_separate_until_phone_given(session):
    visitor = await resolve_customer(session, "gym", [Identity(CHANNEL, channel_key("web", "t1"))], now=T0)
    lead = await resolve_customer(session, "gym", [Identity(PHONE, "919820000000")], display_name="Jane", now=T0)
    assert visitor.id != lead.id
    # the web visitor now types the same phone: both records are the same person
    same = await resolve_customer(
        session, "gym", [Identity(CHANNEL, "web:t1"), Identity(PHONE, "+91 9820000000")], now=T0 + timedelta(hours=1)
    )
    assert len(await _live_customers(session, "gym")) == 1
    kinds = sorted(i.kind for i in await identities_of(session, same.id))
    assert kinds == [CHANNEL, PHONE]
    assert same.display_name == "Jane"
    log = (await session.execute(select(CustomerMergeLog))).scalars().one()
    assert log.kept_id == same.id
    assert log.reason == "same phone 919820000000"


async def test_businesses_never_share_customers(session):
    a = await resolve_customer(session, "gym", [Identity(PHONE, "919820000000")])
    b = await resolve_customer(session, "salon", [Identity(PHONE, "919820000000")])
    assert a.id != b.id
    assert await get_customer(session, "salon", a.id) is None


async def test_undo_merge_splits_them_again(session):
    lead = await resolve_customer(session, "gym", [Identity(EMAIL, "jane@x.com")], display_name="Jane", now=T0)
    wa = await resolve_customer(session, "gym", [Identity(PHONE, "919820000000")], display_name="Mom's phone", now=T0)
    kept = await resolve_customer(session, "gym", [Identity(EMAIL, "jane@x.com"), Identity(PHONE, "919820000000")], now=T0)
    assert kept.id == lead.id  # oldest record wins (created first)
    assert (await get_customer(session, "gym", wa.id)).id == lead.id  # old id follows the merge

    log = (await session.execute(select(CustomerMergeLog))).scalars().one()
    restored = await undo_merge(session, "gym", log.id)
    assert restored.id == wa.id and restored.merged_into_id is None and restored.display_name == "Mom's phone"
    assert [i.kind for i in await identities_of(session, wa.id)] == [PHONE]
    assert [i.kind for i in await identities_of(session, lead.id)] == [EMAIL]
    with pytest.raises(CustomerError):
        await undo_merge(session, "gym", log.id)
    with pytest.raises(CustomerError):
        await undo_merge(session, "salon", log.id)  # other business can't touch it


async def test_delete_customer_forgets_everything_including_merged_records(session):
    a = await resolve_customer(session, "gym", [Identity(EMAIL, "jane@x.com")], now=T0)
    await resolve_customer(session, "gym", [Identity(PHONE, "919820000000")], now=T0)
    await resolve_customer(session, "gym", [Identity(EMAIL, "jane@x.com"), Identity(PHONE, "919820000000")], now=T0)
    other = await resolve_customer(session, "gym", [Identity(PHONE, "85291234567")], now=T0)

    assert await delete_customer(session, "gym", a.id)
    remaining = (await session.execute(select(Customer))).scalars().all()
    assert [c.id for c in remaining] == [other.id]
    assert len((await session.execute(select(CustomerIdentity))).scalars().all()) == 1
    assert (await session.execute(select(CustomerMergeLog))).scalars().all() == []
    assert not await delete_customer(session, "salon", other.id)


async def test_unknown_identity_kind_is_rejected(session):
    with pytest.raises(CustomerError):
        await resolve_customer(session, "gym", [Identity("fax", "123")])
