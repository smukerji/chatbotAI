"""DomainConfig — skills, permissions, and guardrails, expressed as thin
wrappers over deepagents/langchain's own native mechanisms rather than a new
"rules" concept:

  - skills:      paths to skill .md files (create_deep_agent(skills=...))
  - permissions: FilesystemPermission entries (allow/deny/interrupt per path)
  - guardrails:  which prebuilt middleware to enable, with params
                 (ToolCallLimitMiddleware, ModelCallLimitMiddleware,
                 PIIMiddleware, ModelFallbackMiddleware, ...)

A DomainPlugin's config() returns one of these; the harness assembles it into
real create_deep_agent(...) kwargs (skills=, permissions=, plus the resolved
middleware list merged with the plugin's own middleware()).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

import structlog

if TYPE_CHECKING:
    from collections.abc import Iterable

    from deepagents import FilesystemPermission
    from langchain.agents.middleware import AgentMiddleware

log = structlog.get_logger(__name__)

SUPPORTED_PII_TYPES: frozenset[str] = frozenset(
    {"email", "credit_card", "ip", "mac_address", "url"}
)
"""What langchain's PIIMiddleware ships built-in detectors for. Anything else
needs a custom detector, which this config layer has no way to express."""

_PII_ALIASES: dict[str, str] = {
    # The dashboard offered SCREAMING_CASE names (and still has saved domains
    # using them), but the library's detectors are lowercase. Map the ones with
    # a real equivalent rather than making every existing domain unbootable.
    "email_address": "email",
    "creditcard": "credit_card",
    "ip_address": "ip",
    "mac": "mac_address",
}


def _resolve_pii_type(raw: str) -> str | None:
    """Normalize a configured PII type to a name PIIMiddleware accepts, or None
    when it has no built-in detector (SSN, PHONE_NUMBER, MEDICAL_ID ...)."""
    key = raw.strip().lower()
    key = _PII_ALIASES.get(key, key)
    return key if key in SUPPORTED_PII_TYPES else None


@dataclass
class GuardrailConfig:
    """Which prebuilt safety/cost middleware to turn on for a domain, and with
    what parameters. `None` means "don't enable this one" — every field is
    opt-in, since a bare clinic booking agent doesn't need e.g. PII redaction
    the way a domain touching patient free-text notes might.

    tool_call_run_limit / model_call_run_limit cap calls for a single agent
    run (one request); the *_thread_limit variants cap calls across an entire
    conversation thread (all turns sharing a checkpointer thread_id)."""

    tool_call_run_limit: int | None = None
    tool_call_thread_limit: int | None = None
    model_call_run_limit: int | None = None
    model_call_thread_limit: int | None = None
    pii_types: list[str] = field(default_factory=list)
    """PIIMiddleware detector names, e.g. ["email", "phone_number"]."""

    per_tool_call_limit: int | None = None
    """Deterministic backstop against a subagent hammering ONE tool with
    near-duplicate calls (e.g. issue_read called 3x with different `method`
    values, or a search tool re-run after the target was already found by
    id) — independent of tool_call_run_limit, which only caps the TOTAL
    across all tools and doesn't stop one tool from eating that whole
    budget. Applied per subagent, per distinct tool it has, via a separate
    ToolCallLimitMiddleware(tool_name=...) instance for each (see
    tool_call_limit_middleware below) — not expressible through
    guardrail_middleware() since that's built before a subagent's own tool
    list is resolved."""

    tool_retry_max: int | None = 2
    """Retries per failing tool call before the error is handed back to the
    model as a ToolMessage instead of propagating.

    Unlike every other field here, this defaults ON. A raising tool is fatal
    to the whole turn otherwise: StructuredTool.handle_tool_error is False by
    default, and LangGraph's ToolNode only catches *invalid-argument* errors
    while re-raising tool *execution* errors — so an MCP RuntimeError escapes
    the graph entirely and the user gets a generic "temporarily unavailable"
    with the model never seeing that anything failed. A remote MCP server's
    transient failures should be recoverable, not turn-ending.

    Set to None to disable retry/recovery and restore the raise-through
    behavior."""

    summarize_react_history: bool = True
    """Whether react-mode domains summarize conversation history as it grows.

    Only affects react/vanilla domains. create_deep_agent already includes
    SummarizationMiddleware in its base stack, so multi_agent domains get this
    regardless — but create_agent (the react path) does not, leaving nothing to
    bound context growth: a single tool result may reach _MAX_TOOL_RESULT_CHARS
    (20k chars, dynamic_tools.py), a turn may run to recursion_limit=150 steps
    (turn.py), and threads accumulate across every turn sharing one checkpointer
    thread_id.

    Defaults ON for the same reason tool_retry_max does — the failure it
    prevents (a thread that eventually exceeds the model's context window and
    then fails every subsequent turn) is unrecoverable without it. The
    threshold itself is not configurable here on purpose: deepagents derives it
    from the resolved model's own context window, which stays correct when a
    domain overrides the model."""


@dataclass
class DomainConfig:
    skills: list[str] = field(default_factory=list)
    permissions: list[FilesystemPermission] = field(default_factory=list)
    guardrails: GuardrailConfig = field(default_factory=GuardrailConfig)
    behavioral_memory: bool = True
    """Whether the chat route should read/write behavioral-observation memory
    (src/memory/behavioral.py) for this domain — a per-domain opt-out, not a
    harness-wide default baked into the route itself."""


def guardrail_middleware(guardrails: GuardrailConfig) -> list[AgentMiddleware[Any, Any, Any]]:
    """Turn a GuardrailConfig into the real middleware instances deepagents expects."""
    middleware: list[AgentMiddleware[Any, Any, Any]] = []

    if guardrails.tool_retry_max is not None:
        from langchain.agents.middleware import ToolRetryMiddleware

        from src.connectors.errors import NonRetryableToolError

        # on_failure="continue" (the default) hands the exception back to the
        # model as a ToolMessage instead of re-raising. Without this a single
        # raising tool ends the whole turn: StructuredTool.handle_tool_error
        # is False, and ToolNode re-raises tool *execution* errors (it only
        # catches invalid-argument ones), so an MCP RuntimeError escapes the
        # graph and chat.py's catch-all replaces it with a generic
        # "temporarily unavailable" — the model never learns anything failed
        # and cannot correct itself.
        #
        # That protection does NOT reach NonRetryableToolError, despite the
        # exclusion below: on_failure="continue" only fires after a retry is
        # attempted and exhausted, and retry_on returning False here makes
        # the middleware re-raise immediately instead, skipping that path
        # entirely. The recoverable subset of that exception (a stale
        # reference, a conflict, a bad shape — see
        # connectors.errors.is_recoverable_status) is instead caught and
        # turned into a normal ToolMessage-shaped string one layer down, in
        # dynamic_tools._call, before it ever reaches this middleware. A
        # credential/auth failure (401/403) still propagates through here
        # and up to the top-level hard-failure handler (chat/service.py,
        # chat/streaming.py) unchanged — no amount of model retrying fixes a
        # broken credential, so that one keeps failing loudly on purpose.
        #
        # Only fires on raised exceptions. An empty-but-successful result
        # never reaches it; that is handled at the result level instead
        # (dynamic_tools._dumps), a disjoint failure mode.
        middleware.append(
            ToolRetryMiddleware(
                max_retries=guardrails.tool_retry_max,
                retry_on=lambda exc: not isinstance(exc, NonRetryableToolError),
                on_failure="continue",
            )
        )

    # No SummarizationMiddleware here on purpose. create_deep_agent already
    # includes one in its base stack, configured by
    # compute_summarization_defaults() from the model's own context window
    # (trigger at 85% of it, keep the last 10%) — which is strictly better than
    # any fixed token count this config layer could pick, since it adapts when a
    # domain overrides the model. Adding a second instance is also a hard error:
    # create_agent rejects duplicates by middleware *name*, which is the class
    # name, so it fails at build time for every deep-agent domain rather than
    # degrading quietly.
    #
    # The react/vanilla builder path is the one that does NOT get this for
    # free — see build_vanilla_agent.

    if guardrails.tool_call_run_limit is not None or guardrails.tool_call_thread_limit is not None:
        from langchain.agents.middleware import ToolCallLimitMiddleware

        middleware.append(
            ToolCallLimitMiddleware(
                run_limit=guardrails.tool_call_run_limit,
                thread_limit=guardrails.tool_call_thread_limit,
            )
        )

    if (
        guardrails.model_call_run_limit is not None
        or guardrails.model_call_thread_limit is not None
    ):
        from langchain.agents.middleware import ModelCallLimitMiddleware

        middleware.append(
            ModelCallLimitMiddleware(
                run_limit=guardrails.model_call_run_limit,
                thread_limit=guardrails.model_call_thread_limit,
            )
        )

    if guardrails.pii_types:
        from langchain.agents.middleware import PIIMiddleware

        for pii_type in guardrails.pii_types:
            resolved = _resolve_pii_type(pii_type)
            if resolved is None:
                # Skip rather than raise: an unsupported type is a config
                # mistake, but letting it kill agent construction takes the
                # whole domain down — every chat turn 500s with a stack trace,
                # which is far worse than one redaction rule not applying.
                # Logged loudly so it still gets fixed.
                log.warning(
                    "pii_type_unsupported",
                    pii_type=pii_type,
                    supported=sorted(SUPPORTED_PII_TYPES),
                )
                continue
            middleware.append(PIIMiddleware(resolved))

    return middleware


def per_tool_call_limit_middleware(
    guardrails: GuardrailConfig, tool_names: list[str], *, exclude: Iterable[str] = ()
) -> list[AgentMiddleware[Any, Any, Any]]:
    """One ToolCallLimitMiddleware(tool_name=t, run_limit=...) per distinct
    tool in `tool_names`, when guardrails.per_tool_call_limit is set.

    A hard, deterministic ceiling per tool — unlike prompt instructions
    ("stop once you have enough", "don't call every read mode"), this can't
    be talked past by a model that decides one more lookup is worth it. Kept
    separate from guardrail_middleware() because it needs the subagent's
    resolved tool list, which doesn't exist yet at the point
    guardrail_middleware() runs (that's built once, domain-wide, before any
    subagent's tools are resolved).

    `exclude` (a per-subagent `SubagentDef.tool_call_limits`' keys, see
    `tool_call_limit_overrides_middleware` below) drops those tool names
    from this blanket pass — `ToolCallLimitMiddleware`'s `.name` is
    `f"ToolCallLimitMiddleware[{tool_name}]"` regardless of its `run_limit`,
    so building one here *and* one in the override for the same tool gives
    `create_agent` two same-named middleware instances, which it rejects
    outright (`AssertionError: Please remove duplicate middleware
    instances.`) — found by actually driving a chat turn for a clinic whose
    `CLINIC_GUARDRAILS.per_tool_call_limit` and a subagent's
    `tool_call_limits` both named a wiki tool. The override wins for its own
    tools; every other tool the subagent holds still gets the blanket cap.
    """
    if guardrails.per_tool_call_limit is None or not tool_names:
        return []

    from langchain.agents.middleware import ToolCallLimitMiddleware

    excluded = set(exclude)
    # dict.fromkeys instead of set(): stable, deterministic ordering for the
    # resulting middleware list (matters for reproducible agent construction
    # and easier debugging) — order has no functional effect on the limits
    # themselves, each instance is independent.
    return [
        ToolCallLimitMiddleware(tool_name=t, run_limit=guardrails.per_tool_call_limit)
        for t in dict.fromkeys(tool_names)
        if t not in excluded
    ]


def tool_call_limit_overrides_middleware(
    limits: dict[str, int],
) -> list[AgentMiddleware[Any, Any, Any]]:
    """One `ToolCallLimitMiddleware(tool_name=t, run_limit=n)` per entry in
    `limits` — a per-subagent override that takes precedence over
    `per_tool_call_limit_middleware` above for these specific tool names
    (which excludes them from its own blanket pass; see its docstring for
    why the two can't both cover the same tool). Keyed directly by tool name
    (from `SubagentDef.tool_call_limits`) rather than a resolved tool list,
    since each entry already names exactly which tool it caps and at what
    run limit; unlike the domain-wide cap, different tools on the same
    subagent can have different limits here."""
    if not limits:
        return []

    from langchain.agents.middleware import ToolCallLimitMiddleware

    return [
        ToolCallLimitMiddleware(tool_name=name, run_limit=limit) for name, limit in limits.items()
    ]


def tool_names_of(tools: Any) -> list[str]:
    """Best-effort tool names for per-tool middleware.

    `DomainPlugin.tools()` is typed `Sequence[BaseTool | Callable[..., object]]`.
    Every real source returns BaseTool today, but the bare-callable branch is
    part of the contract, and a raw function has `__name__` rather than `.name`
    — reaching straight for `.name` would crash agent construction for the
    whole domain.
    """
    names = []
    for t in tools:
        name = getattr(t, "name", None) or getattr(t, "__name__", "")
        if name:
            names.append(name)
    return names


def agent_middleware(
    plugin_middleware: Any,
    guardrails: GuardrailConfig,
    tools: Any,
    *,
    tool_call_limit_overrides: dict[str, int] | None = None,
) -> list[AgentMiddleware[Any, Any, Any]]:
    """The complete middleware stack for one agent — the single place that
    decides what every agent gets.

    Both builders and the per-subagent path call this instead of assembling
    the list themselves. That duplication is not hypothetical: it is exactly
    how `per_tool_call_limit` came to be silently ignored in react mode, where
    one agent holds *every* tool and the cap matters most. Adding a new
    middleware here now reaches all three call sites at once.

    `tool_call_limit_overrides` is the per-subagent path's own
    `SubagentDef.tool_call_limits`, passed through so the blanket
    per-tool-call-limit pass below excludes those tool names — see
    `per_tool_call_limit_middleware`'s docstring for why the two can't both
    cover the same tool. The two builders never pass this; they have no
    per-subagent override concept.
    """
    return [
        # Must wrap every provider invocation before any provider-specific
        # adapter serializes messages. This protects the root graph and each
        # Deep Agent subagent from malformed tool-call transcripts.
        _tool_transcript_integrity_middleware(),
        *plugin_middleware,
        *guardrail_middleware(guardrails),
        *per_tool_call_limit_middleware(
            guardrails, tool_names_of(tools), exclude=tool_call_limit_overrides or ()
        ),
    ]


def _tool_transcript_integrity_middleware() -> AgentMiddleware[Any, Any, Any]:
    """Late import avoids loading agent middleware during schema import."""
    from src.agents.tool_transcript import ToolTranscriptIntegrityMiddleware

    return ToolTranscriptIntegrityMiddleware()
