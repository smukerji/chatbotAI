"""Shared connector-error types.

Used by every ConnectorClient implementation (McpClient, RestShimClient) and
by CircuitBreakingConnectorClient, which wraps both. Kept separate from any
one client implementation because the concept isn't protocol-specific: a
request a second identical call cannot fix is the same idea whether it came
back over JSON-RPC or a plain REST response.
"""

from __future__ import annotations

_NON_RETRYABLE_STATUS_CODES = frozenset({400, 401, 403, 404, 409, 422})

_RECOVERABLE_STATUS_CODES = frozenset({400, 404, 409, 422})
"""The subset of non-retryable statuses about *this request* (a stale
reference, a not-found id, a conflict, a bad shape) rather than about the
connector's own credentials. The model can plausibly recover from these by
adjusting its next call, so a caller may choose to hand them back as a normal
tool result instead of raising. 401/403 are deliberately excluded — no
amount of the model retrying or rephrasing fixes a broken credential, so
those still belong on the hard-failure path."""


class NonRetryableToolError(RuntimeError):
    """A request the provider will not succeed by retrying unchanged.

    Two things key off this type, both because a bad request says nothing
    about whether the connector itself is reachable:
    - ToolRetryMiddleware (src/domains/config.py) excludes it from
      `retry_on`, so a doomed retry is never attempted with the same broken
      arguments.
    - CircuitBreakingConnectorClient (circuit.py) never counts it toward the
      connector's failure budget, so one bad call can't trip a breaker that
      then blocks unrelated, valid calls on the same connector.
    """

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class TemporarilyUnavailableToolError(RuntimeError):
    """A transient connector failure already made safe for an agent to read.

    The dynamic tool wrapper turns this into a normal tool result rather than
    letting generic retry middleware repeat a slow request. The circuit breaker
    still sees the raised error first, so repeated outages continue to trip its
    normal protection.
    """


class CatalogFilterError(RuntimeError):
    """A registered tool-result filter (dynamic_tools.set_catalog_result_filter)
    itself failed to produce a decision.

    Not protocol- or domain-specific: any filter hook wired into the dynamic
    tool wrapper raises this to signal "I could not decide, do not guess" --
    e.g. DKL's guardrail-judge list-filter mode (domains/dkl/catalog_guardrails.py)
    on a failed model call. `_call` fails closed on this: the whole tool
    result is withheld rather than passed through unfiltered.
    """


class WritePreflightBlockedError(RuntimeError):
    """A registered pre-write check (dynamic_tools.set_write_preflight_check)
    rejected a mutation before the connector was ever called.

    Not protocol- or domain-specific, same reasoning as CatalogFilterError:
    any pre-flight hook wired into the dynamic tool wrapper raises this to
    mean "this write must not proceed" -- covering both a genuine rule match
    and, failing closed, a check that could not reach a decision at all --
    e.g. DKL's booking guardrail pre-flight (domains/dkl/booking_guardrails.py)
    rejecting a booking whose target product matches an active Block
    guardrail. `_call` never attempts the underlying write when this is
    raised.
    """


def is_non_retryable_status(status_code: int) -> bool:
    """True for an HTTP status a second identical call cannot fix."""
    return status_code in _NON_RETRYABLE_STATUS_CODES


def is_recoverable_status(status_code: int) -> bool:
    """True for a non-retryable status the model can plausibly act on by
    adjusting its next call — as opposed to 401/403, a credential/auth
    failure only an operator can fix, which must keep hard-failing."""
    return status_code in _RECOVERABLE_STATUS_CODES
