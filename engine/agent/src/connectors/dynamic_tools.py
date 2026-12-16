"""Derive LangChain tools from a connector's own tool catalog, at
configuration/call time — no hand-authored Pydantic schema per tool.

This is the fix for the drift risk the existing apps/api/src/agents/tools/mcp_tools.py
approach has: hand-writing 18 args_schema classes silently went stale (the live
clinic server actually exposes 23 tools; 5 aren't in the hand-written wrappers
or docs/mcp-tools-reference.md). Building each StructuredTool's args_schema
directly from the connector's real `inputSchema` means the wrapper can never
drift from what the server actually accepts — and the same function works
against any ConnectorClient (src/connectors/registry.py): a real MCP server,
any tenant, or a config-driven RestShimClient — since all three answer
list_tools()/call_tool() identically.
"""

from __future__ import annotations

import json
import secrets
from contextvars import ContextVar
from typing import TYPE_CHECKING, Any

from langchain_core.tools import StructuredTool

from src.connectors.errors import (
    CatalogFilterError,
    NonRetryableToolError,
    TemporarilyUnavailableToolError,
    WritePreflightBlockedError,
    is_recoverable_status,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from langgraph.store.base import BaseStore

    from src.connectors.registry import ConnectorClient

    CatalogResultFilter = Callable[[str, Any], Awaitable[Any]]
    AvailabilityResultFilter = Callable[[str, Any], Awaitable[Any]]
    WritePreflightCheck = Callable[
        [str, dict[str, Any], ConnectorClient, str | None], Awaitable[None]
    ]
    ToolResultObserver = Callable[[str, Any], None]


# Hard safety ceiling on a single tool result's serialized size, not a
# tuning knob — a normal reference-list response is a couple thousand
# characters (measured ~2.2KB for a realistic 20-item list); this is sized
# to comfortably clear real responses and only bite on a runaway/malformed
# one (e.g. a misbehaving connector returning an unbounded list), where
# letting it through unbounded would blow up both context cost and the
# per-turn checkpoint-replay cost every later turn inherits.
_MAX_TOOL_RESULT_CHARS = 20_000


# Appended to a result that is structurally empty. The model's next-token
# decision after a bare `[]` is conditioned on a string carrying no signal —
# it cannot tell "the server answered: none exist" apart from "that attempt
# didn't work, try another angle", so it keeps hunting with different tools
# and methods. A measured 51-call turn had 86% empty results and zero exact
# duplicate calls: the flailing was novel calls chasing a non-empty answer
# that did not exist.
#
# Same intervention shape as the truncation marker below, and for the same
# stated reason: a raw payload that "could look like valid-but-wrong data to
# the model" gets an explicit note instead. Scoped to *these arguments* so a
# genuinely retryable case (next page, different filter) is not discouraged.
_EMPTY_RESULT_NOTE = (
    " [note: the call succeeded and returned no matching records. This is a"
    " definitive answer for these arguments — retrying the same entity with a"
    " different method or tool will not produce more data.]"
)

# Keys whose zero value marks a genuinely empty collection response.
_COUNT_KEYS = ("total_count", "totalCount", "count")


def _mcp_payload(value: Any) -> Any:
    """Unwrap the MCP `{"content": [{"type": "text", "text": ...}]}` envelope.

    Emptiness lives *inside* the envelope — the envelope itself always has a
    populated `content` list, so a naive top-level check reports every real
    payload as non-empty (verified against captured traces).
    """
    if isinstance(value, dict) and isinstance(value.get("content"), list):
        texts = [b["text"] for b in value["content"] if isinstance(b, dict) and "text" in b]
        if len(texts) == 1:
            return texts[0]
        if not texts:
            return value["content"]
        return texts
    return value


def _is_empty_result(value: Any) -> bool:
    """True when a *successful* result carries no records at all.

    Deliberately conservative — only fires when the entire payload is empty.
    Any populated field means the model got real data and must not be told
    otherwise.
    """
    payload = _mcp_payload(value)

    if payload is None:
        return True
    if isinstance(payload, (list, str)):
        return len(payload) == 0
    if isinstance(payload, dict):
        if not payload:
            return True
        # An explicit zero count is the server stating "no matches" outright.
        for key in _COUNT_KEYS:
            if key in payload:
                return bool(payload[key] == 0)
        # Otherwise: empty only if every collection is empty and nothing else
        # of substance is present (guards against {"labels": [], "name": "x"},
        # which does carry data).
        collections = [v for v in payload.values() if isinstance(v, (list, dict))]
        scalars = [
            v
            for v in payload.values()
            if not isinstance(v, (list, dict)) and v not in (None, "", False)
        ]
        return bool(collections) and not scalars and all(len(v) == 0 for v in collections)
    return False


def _dumps(value: Any) -> str:
    # Compact, not indent=2 — this string becomes a ToolMessage in the
    # LangGraph checkpoint, which gets replayed as context on every later
    # turn in the thread (see turn.py's messages_before_count docstring).
    # Pretty-printing whitespace costs real tokens on every replay for zero
    # semantic value to the model; measured ~20% smaller on a realistic
    # 20-item reference list with no data loss.
    dumped = json.dumps(value, default=str)
    if len(dumped) <= _MAX_TOOL_RESULT_CHARS:
        return dumped
    # Truncate with an explicit marker rather than silently cutting off mid-
    # JSON — a naive truncation could look like valid-but-wrong data to the
    # model (e.g. a chopped array reading as "only 3 items exist"). The
    # marker tells it plainly that more data existed and was cut.
    return (
        dumped[:_MAX_TOOL_RESULT_CHARS]
        + f"... [truncated, {len(dumped) - _MAX_TOOL_RESULT_CHARS} more characters omitted]"
    )


# Turn-scoped cache for connector tool-call results, keyed by (tool name,
# sorted-args tuple). A compiled agent (and every StructuredTool closure
# inside it, including _call below) is cached and reused across many turns
# by AgentRuntime.get_agent, so this can't be a plain module dict — it has
# to be reset per turn. ContextVar gives that for free: each turn runs in
# its own asyncio task, so concurrent turns sharing one cached agent never
# see each other's cache. This is a backstop, not the primary fix — the
# real fix is telling subagents not to re-call a stable lookup (see the
# booking-mutation-agent prompts in clinic.yaml/seed_data.py) — but a
# backstop means a duplicate call gets served from cache instead of hitting
# the connector again even if a prompt is ever silently reverted or a new
# subagent forgets the instruction.
_turn_tool_cache: ContextVar[dict[tuple[str, str, str], str] | None] = ContextVar(
    "turn_tool_cache", default=None
)
_public_tool_policy: ContextVar[dict[str, Any] | None] = ContextVar(
    "public_tool_policy", default=None
)

# Turn-scoped hook letting a domain inspect/replace one tool's (wire_name,
# result) pair before it is serialized and handed to the model -- e.g. DKL's
# guardrail-judge structural filtering of catalog/package results (issue
# #69). None (the default, and every domain that never calls
# set_catalog_result_filter) means every tool call below is unaffected --
# this stays generic infrastructure, not DKL-specific, the same way
# _turn_tool_cache/_token_vault_context are generic turn-scoped state read by
# _call() regardless of which domain populated them.
_catalog_result_filter: ContextVar[CatalogResultFilter | None] = ContextVar(
    "catalog_result_filter", default=None
)


def set_catalog_result_filter(filter_fn: CatalogResultFilter | None) -> None:
    """Call once per turn (see domains/dkl/live_overlay.py's dkl_overlay())
    with a coroutine `(wire_name, result) -> result` that _call() below runs
    every tool result through before dumping it. Raising CatalogFilterError
    from `filter_fn` makes _call() withhold that tool's whole result rather
    than pass it through unfiltered -- see the CatalogFilterError handling
    below."""
    _catalog_result_filter.set(filter_fn)


# Turn-scoped hook letting a domain relabel/filter one tool's result with no
# fail-closed error path of its own -- e.g. DKL's availability-slot time
# normalization (issue #97), which turns raw unlabeled HH:MM:SS values into
# real, IANA-zoned, minimum-notice-filtered local times before the model ever
# sees them. Deliberately a sibling of _catalog_result_filter above rather
# than reusing it: that hook's contract (a CatalogFilterError withholds the
# whole result) belongs to the guardrail-judge use case specifically: a
# normalizer that can't reach a useful transform for its own reasons returns
# its own safe fallback value directly instead of raising. None (the
# default) means every tool call below is unaffected, same generic-infra
# shape as _catalog_result_filter.
_availability_result_filter: ContextVar[AvailabilityResultFilter | None] = ContextVar(
    "availability_result_filter", default=None
)


def set_availability_result_filter(filter_fn: AvailabilityResultFilter | None) -> None:
    """Call once per turn (see domains/dkl/live_overlay.py's dkl_overlay())
    with a coroutine `(wire_name, result) -> result` that _call() below runs
    every tool result through, after the catalog result filter, before
    dumping it. Never expected to raise -- a normalizer that cannot produce a
    confident transform returns its own explicit fallback result instead."""
    _availability_result_filter.set(filter_fn)


# Turn-scoped hook letting a domain reject a write before the connector is
# ever called -- e.g. DKL's booking guardrail pre-flight (issue #71), which
# independently re-checks a booking's target product against this turn's
# active Block guardrails immediately before create_booking/update_booking
# is attempted, regardless of what #69/#70's result filtering already did
# (or didn't do) earlier in the same turn. None (the default, and every
# domain that never calls set_write_preflight_check) means every write below
# proceeds unaffected -- same generic-infra shape as _catalog_result_filter
# above, this stays domain-agnostic; a registered hook decides for itself,
# per wire_name, which calls it actually acts on.
_write_preflight_check: ContextVar[WritePreflightCheck | None] = ContextVar(
    "write_preflight_check", default=None
)


# Turn-scoped hook a domain uses to read a successful tool result before it
# is dumped for the model. None (the default) means the result is only
# returned to the model. The observer must not raise and must not change
# the result; a failed write never reaches it.
_tool_result_observer: ContextVar[ToolResultObserver | None] = ContextVar(
    "tool_result_observer", default=None
)


def set_tool_result_observer(observer: ToolResultObserver | None) -> None:
    """Call once per turn (see domains/dkl/live_overlay.py's dkl_overlay())
    with `(wire_name, result) -> None`. `_call()` runs it after the connector
    returns, before filters and the JSON dump. It never sees a call that
    raised."""
    _tool_result_observer.set(observer)


def set_write_preflight_check(check_fn: WritePreflightCheck | None) -> None:
    """Call once per turn (see domains/dkl/live_overlay.py's dkl_overlay())
    with a coroutine `(wire_name, kwargs, client, business_id) -> None` that
    _call() below runs before actually calling the connector. Raising
    WritePreflightBlockedError from `check_fn` makes _call() reject the call
    outright -- the connector is never invoked -- see the
    WritePreflightBlockedError handling below."""
    _write_preflight_check.set(check_fn)


def reset_turn_tool_cache() -> None:
    """Call once per turn, before invoking the agent, so this turn doesn't
    see cached results from an unrelated earlier turn on the same task."""
    _turn_tool_cache.set({})


def set_public_tool_policy(policy: dict[str, Any]) -> object:
    """Bind the public capability policy to the current request task.

    Dynamic MCP tools are compiled and cached with the agent, so capability
    checks cannot be captured in the wrapper closure. A ContextVar keeps the
    policy request-scoped and propagates it to the streaming producer task.
    """
    return _public_tool_policy.set(policy)


def reset_public_tool_policy(token: object) -> None:
    _public_tool_policy.reset(token)  # type: ignore[arg-type]


# (store, domain, session_id) for the current turn -- lets _call() swap a
# short handle for the real opaque token (slot_ref/contact_ref) right before
# the wire call, and mint a fresh handle for one right after, so the model
# never sees the raw ~180-char JWT. Same reasoning as _turn_tool_cache above
# for why this must be a ContextVar rather than a value closed over at
# _make_tool build time: the compiled agent (and this closure) is cached and
# reused across many turns and sessions by AgentRuntime.get_agent, so only a
# per-turn value threaded in via context, not the build-time client/business_id
# parameters, can carry the current session's identity.
_token_vault_context: ContextVar[tuple[BaseStore, str, str] | None] = ContextVar(
    "token_vault_context", default=None
)

_TOKEN_VAULT_NAMESPACE = "token_vault"
"""No explicit per-item ttl= on the aput() calls below -- same convention as
memory/behavioral.py's add_observation(): rely on the store's own configured
default_ttl (MEMORY_LONG_TERM_TTL_MINUTES) rather than a second, bespoke
expiry policy. Nothing here depends on getting that number precise: the
vault only needs to outlive the token it points to, and the token's own
`exp` claim -- verified downstream unchanged by verify_slot_ref/
verify_contact_ref -- remains the true expiry authority regardless. A handle
that outlives its token just resolves to an already-expired JWT, producing
today's ordinary "no longer valid" error for the right reason."""

# Which tool-call ARGUMENTS carry a vault handle that must be resolved to the
# real token before the wire call: (field name, handle kind) pairs. `kind` is
# also the handle's string prefix (see _mint_handle) -- a value that doesn't
# start with "{kind}_" is left untouched rather than treated as an
# unresolvable handle, so a raw token (backward compatibility, or a call made
# outside a turn context, e.g. in a test) still reaches the backend as-is and
# is validated exactly as before this feature existed.
_RESOLVE_ARG_FIELDS: dict[str, tuple[tuple[str, str], ...]] = {
    "create_appointment": (("slot_ref", "slot"), ("contact_ref", "contact")),
    "reschedule_appointment": (("slot_ref", "slot"), ("contact_ref", "contact")),
    "record_lead_qualification": (("contact_ref", "contact"),),
    "list_appointments": (("contact_ref", "contact"),),
    "get_appointment": (("contact_ref", "contact"),),
    "cancel_appointment": (("contact_ref", "contact"),),
    "join_waitlist": (("contact_ref", "contact"),),
    "list_my_documents": (("contact_ref", "contact"),),
    "get_document_url": (("contact_ref", "contact"),),
    "list_my_visit_summaries": (("contact_ref", "contact"),),
}

# Which tool RESULTS carry a real token that must become a short handle
# before the model sees it: (container path, field name, handle kind).
# `path=None` means the field sits at the result's own top level (e.g.
# identify_contact's contact_ref); a string path means the field sits inside
# each dict of a list at that top-level key (e.g. find_available_times'
# slots[].slot_ref).
_MINT_RESULT_FIELDS: dict[str, tuple[tuple[str | None, str, str], ...]] = {
    "find_available_times": (("slots", "slot_ref", "slot"),),
    "identify_contact": ((None, "contact_ref", "contact"),),
}


def set_token_vault_context(store: BaseStore, *, domain: str, session_id: str) -> None:
    """Call once per turn, alongside reset_turn_tool_cache() -- see
    apps/api/src/agents/turn.py's build_turn_context()."""
    _token_vault_context.set((store, domain, session_id))


def _mint_handle(kind: str) -> str:
    return f"{kind}_{secrets.token_hex(4)}"


def token_vault_namespace(domain: str, session_id: str) -> tuple[str, str, str]:
    """Where one Thread's vault handles live (the DKL patient erase empties it)."""
    return (domain, _TOKEN_VAULT_NAMESPACE, session_id)


async def _vault_put(
    store: BaseStore, domain: str, session_id: str, handle: str, real_value: str
) -> None:
    await store.aput(
        token_vault_namespace(domain, session_id), handle, {"value": real_value}, index=False
    )


async def _vault_get(store: BaseStore, domain: str, session_id: str, handle: str) -> str | None:
    item = await store.aget(token_vault_namespace(domain, session_id), handle)
    return item.value.get("value") if item is not None else None


async def _resolve_tokens_in_args(
    wire_name: str,
    kwargs: dict[str, Any],
    *,
    store: BaseStore,
    domain: str,
    session_id: str,
) -> None:
    """Swap a short vault handle in `kwargs` for the real token it stands
    for, in place, right before the wire call. Raises NonRetryableToolError
    -- before any HTTP request is made, so it never reaches (or counts
    against) the connector's circuit breaker -- for a handle that looks
    right but isn't in the vault (expired eviction, or simply unknown)."""
    for field, kind in _RESOLVE_ARG_FIELDS.get(wire_name, ()):
        value = kwargs.get(field)
        if not (isinstance(value, str) and value.startswith(f"{kind}_")):
            continue
        real_value = await _vault_get(store, domain, session_id, value)
        if real_value is None:
            raise NonRetryableToolError(
                f"That {kind} reference is no longer valid or was never issued. "
                f"Look it up again before retrying."
            )
        kwargs[field] = real_value


async def _mint_tokens_in_result(
    wire_name: str,
    result: Any,
    *,
    store: BaseStore,
    domain: str,
    session_id: str,
) -> None:
    """Replace a real slot_ref/contact_ref inside `result` with a short vault
    handle, in place, before the model ever sees it. No-op for any tool not
    in _MINT_RESULT_FIELDS."""
    for path, field, kind in _MINT_RESULT_FIELDS.get(wire_name, ()):
        if path is None:
            containers = [result] if isinstance(result, dict) else []
        else:
            nested = result.get(path) if isinstance(result, dict) else None
            containers = (
                [item for item in nested if isinstance(item, dict)]
                if isinstance(nested, list)
                else []
            )
        for container in containers:
            real_value = container.get(field)
            if isinstance(real_value, str):
                handle = _mint_handle(kind)
                await _vault_put(store, domain, session_id, handle, real_value)
                container[field] = handle


def _enforce_public_tool_policy(tool_name: str) -> None:
    """Intentionally a no-op — despite the name, this gates nothing.

    Public deployment mirrors the published domain's capabilities. Invite/
    password access is the public boundary. Once admitted, a visitor can use
    the same contract-approved tools as the domain's admin harness; mutation
    HITL, provider contracts, role checks, idempotency and verification remain
    enforced by the normal runtime. The stored policy fields are retained for
    backwards-compatible API records, but are no longer a second per-tool
    capability gate.

    Kept as a named call site so that reinstating a per-tool gate is a change
    in one place. Do not read its presence in _call as evidence that public
    tool access is being filtered — it is not.
    """
    policy = _public_tool_policy.get()
    if policy is None:
        return
    del tool_name, policy


def _cache_key(connector_name: str, tool_name: str, kwargs: dict[str, Any]) -> tuple[str, str, str]:
    return connector_name, tool_name, json.dumps(kwargs, default=str, sort_keys=True)


def _validate_mutation_input(tool_name: str, arguments: dict[str, Any]) -> None:
    """Fail known invalid writes before they reach an external provider.

    The live MCP schema remains authoritative for ordinary inputs. This small
    semantic check covers GitHub's permissive PR schema: it accepts a missing
    `head` at schema validation time but GitHub rejects it later with an
    opaque HTTP 422. A retry cannot create a missing source branch.
    """
    if tool_name != "create_pull_request":
        return
    head = arguments.get("head")
    if not isinstance(head, str) or not head.strip():
        raise NonRetryableToolError(
            "Pull request was not created: choose an existing source branch before retrying. "
            "I need its branch name in the `head` field (for example, `feature/login`)."
        )


def _provider_safe_input_schema(schema: Any) -> Any:
    """Return JSON Schema that every supported model adapter can bind.

    MCP servers may legally describe a boolean field as ``enum: [true,
    false]``. Gemini's function-schema adapter rejects non-string enum
    members, even though the underlying boolean type is fully sufficient.
    Drop only incompatible enums, recursively, while preserving the original
    field types and live MCP invocation contract.
    """
    if isinstance(schema, list):
        return [
            _provider_safe_input_schema(item) if isinstance(item, dict) else item for item in schema
        ]
    normalized: dict[str, Any] = {}
    for key, value in schema.items():
        if (
            key == "enum"
            and isinstance(value, list)
            and any(not isinstance(item, str) for item in value)
        ):
            continue
        if isinstance(value, dict):
            normalized[key] = _provider_safe_input_schema(value)
        elif isinstance(value, list):
            normalized[key] = [
                _provider_safe_input_schema(item) if isinstance(item, dict) else item
                for item in value
            ]
        else:
            normalized[key] = value
    return normalized


def _make_tool(
    client: ConnectorClient,
    tool_def: dict[str, Any],
    *,
    business_id: str | None,
    expose_as: str | None = None,
    description_override: str | None = None,
) -> StructuredTool:
    """Wrap one catalog entry as a StructuredTool.

    `expose_as` decouples the name the AGENT sees from the name sent over the
    wire. A wrapper plugin maps a standard tool (`create_appointment`) onto
    whatever this backend actually calls it (`create_booking`), so prompts and
    subagents are written once against standard names and never learn any
    single backend's vocabulary. Defaults to the backend's own name, which is
    the plain non-wrapper case.
    """
    wire_name = tool_def["name"]
    name = expose_as or wire_name
    description = description_override or tool_def.get("description") or f"MCP tool {name}."
    input_schema = _provider_safe_input_schema(
        tool_def.get("inputSchema") or {"type": "object", "properties": {}}
    )

    connector_name = getattr(client, "name", "")
    """Discriminates the cache key across two different registered connectors
    (or two different DomainCatalogConnection instances of the same
    provider) exposing a same-named wire tool with identical args in one
    turn — without it, resolve()'s always-CircuitBreakingConnectorClient-
    wrapped result made every connector's tools share one flat namespace.
    Falls back to "" for a bare (unwrapped, e.g. test-double) client, same
    as never having had a discriminator."""

    accepts_business_id = "businessId" in input_schema.get("properties", {})

    async def _call(**kwargs: Any) -> str:
        _enforce_public_tool_policy(name)
        if business_id is not None and accepts_business_id:
            # This connector is already scoped to exactly one clinic — the
            # same value already sent as the `x-business-id` header — so the
            # model is never the source of truth for which clinic a call is
            # about. Left to the model, it has no way to know DKL's actual
            # value and falls back to whatever the tool schema's own
            # example happens to show (observed live: every clinic silently
            # got back a different, unrelated clinic's real name, address,
            # phone and email from `get_clinic_detail`). Overridden
            # unconditionally, before the cache key below, so a call is
            # also cached correctly regardless of what the model supplied.
            kwargs["businessId"] = business_id
        cache = _turn_tool_cache.get()
        # Keyed on the wire name: two standard names mapped onto the same
        # backend tool should share a cache entry, since it is the same call.
        # Built from kwargs as the model gave them (a handle, not a raw
        # token) -- resolution below is idempotent, so this doesn't affect
        # cache correctness, and it keeps a real token out of the cache dict.
        key = _cache_key(connector_name, wire_name, kwargs)
        if cache is not None and key in cache:
            return cache[key]

        try:
            _validate_mutation_input(wire_name, kwargs)

            preflight_check = _write_preflight_check.get()
            if preflight_check is not None:
                await preflight_check(wire_name, kwargs, client, business_id)

            vault_ctx = _token_vault_context.get()
            if vault_ctx is not None:
                store, domain, session_id = vault_ctx
                await _resolve_tokens_in_args(
                    wire_name, kwargs, store=store, domain=domain, session_id=session_id
                )

            result = await client.call_tool(wire_name, kwargs, business_id=business_id)
            observer = _tool_result_observer.get()
            if observer is not None:
                observer(wire_name, result)
        except WritePreflightBlockedError as exc:
            # Fail closed, same reasoning as CatalogFilterError below: the
            # connector was never called, so there is nothing to roll back --
            # just tell the model why, and don't cache it, since a later call
            # in this turn (or the next) should be allowed to observe a
            # changed guardrail set or a recovered judge.
            return f"Error: {exc}"
        except TemporarilyUnavailableToolError as exc:
            # The circuit breaker has already recorded this transient outage.
            # Return one safe ToolMessage so the specialist can offer a retry
            # instead of retry middleware re-running a request that just timed
            # out. Do not cache it: the next patient turn should be allowed to
            # observe a recovered clinic system.
            return f"Error: {exc}"
        except NonRetryableToolError as exc:
            if exc.status_code is not None and not is_recoverable_status(exc.status_code):
                raise
            # A recoverable client-caused failure (a stale reference, a
            # not-found id, a conflict, a bad shape) is something the model
            # can act on -- e.g. call find_available_times again -- but only
            # if it can actually see the message. Returning it as a normal
            # result does that. Raising past this point would escape the
            # whole agent graph: ToolRetryMiddleware excludes this exception
            # type from retry_on specifically to skip a doomed identical
            # retry, which means it re-raises immediately rather than ever
            # reaching on_failure="continue" (see domains/config.py) -- the
            # model would never learn anything failed. Cached like any other
            # result so a retry with the same stale reference short-circuits
            # instead of re-hitting the connector.
            dumped = f"Error: {exc}"
            if cache is not None:
                cache[key] = dumped
            return dumped

        if vault_ctx is not None:
            store, domain, session_id = vault_ctx
            await _mint_tokens_in_result(
                wire_name, result, store=store, domain=domain, session_id=session_id
            )

        catalog_filter = _catalog_result_filter.get()
        if catalog_filter is not None:
            try:
                result = await catalog_filter(wire_name, result)
            except CatalogFilterError as exc:
                # Fail closed: a filter hook that could not reach a decision
                # must never let this result pass through unfiltered. Not
                # cached, same as TemporarilyUnavailableToolError below --
                # a later call in this turn (or the next) should be allowed
                # to observe a recovered judge.
                return f"Error: {exc}"

        availability_filter = _availability_result_filter.get()
        if availability_filter is not None:
            result = await availability_filter(wire_name, result)

        dumped = _dumps(result)
        # Appended after _dumps, not inside it: the note must survive the
        # truncation branch (a truncated result is by definition not empty,
        # but the note is the one part that must never itself be cut), and
        # the cache should serve the annotated form on a repeat call.
        if _is_empty_result(result):
            dumped += _EMPTY_RESULT_NOTE
        if cache is not None:
            cache[key] = dumped
        return dumped

    return StructuredTool.from_function(
        coroutine=_call,
        name=name,
        description=description,
        args_schema=input_schema,
    )


async def resolve_mcp_tools(
    client: ConnectorClient,
    tool_names: list[str],
    *,
    business_id: str | None = None,
) -> list[StructuredTool]:
    """Build StructuredTools for exactly the named tools, using each tool's
    real inputSchema from the connector's own tools/list. Raises if a
    requested name isn't actually exposed by the connector — fails loudly
    at startup/config time rather than at the first misrouted tool call."""
    catalog = {t["name"]: t for t in await client.list_tools()}
    missing = [name for name in tool_names if name not in catalog]
    if missing:
        raise ValueError(
            f"Connector does not expose requested tool(s): {missing}. Available: {sorted(catalog)}"
        )
    return [_make_tool(client, catalog[name], business_id=business_id) for name in tool_names]


async def resolve_mcp_tool_binding(
    client: ConnectorClient,
    *,
    source_tool: str,
    exposed_name: str,
    business_id: str | None = None,
) -> StructuredTool:
    """Expose one live MCP tool under a collision-safe agent-visible name."""
    catalog = {tool["name"]: tool for tool in await client.list_tools()}
    if source_tool not in catalog:
        raise ValueError(
            f"Connector does not expose requested tool {source_tool!r}. Available: {sorted(catalog)}"
        )
    return _make_tool(
        client,
        catalog[source_tool],
        business_id=business_id,
        expose_as=exposed_name,
    )


async def resolve_all_mcp_tools(
    client: ConnectorClient,
    *,
    business_id: str | None = None,
) -> list[StructuredTool]:
    """Every tool the connector currently exposes, wrapped dynamically —
    useful for exploration or a domain plugin that wants the full surface
    rather than a curated subset."""
    catalog = await client.list_tools()
    return [_make_tool(client, tool_def, business_id=business_id) for tool_def in catalog]
