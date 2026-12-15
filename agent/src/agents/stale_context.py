"""What the Orchestrator is told when a patient writes after a long silence on a
thread that never expires (issue #123).

Stored messages carry no timestamps, so without this the model cannot tell "yes,
that one" typed a minute after an offer from the same words typed three days
after it. The note carries the gap and the consequence; the wording of anything
the patient reads stays the model's.
"""

from __future__ import annotations

_HOURS_PER_DAY = 24
# Under two days "47 hours" is still the clearer figure; beyond that, days.
_DAYS_FROM_HOURS = 2 * _HOURS_PER_DAY


def _how_long_ago(gap_hours: float) -> str:
    if gap_hours < 1:
        minutes = max(1, round(gap_hours * 60))
        return f"about {minutes} minute{'s' if minutes != 1 else ''} ago"
    if gap_hours < _DAYS_FROM_HOURS:
        hours = round(gap_hours)
        return f"about {hours} hour{'s' if hours != 1 else ''} ago"
    days = round(gap_hours / _HOURS_PER_DAY)
    return f"about {days} days ago"


def stale_context_note(gap_hours: float) -> str:
    """The note for a patient whose previous message was `gap_hours` ago."""
    return (
        "<stale_context>\n"
        f"The patient's previous message was {_how_long_ago(gap_hours)}. Anything offered "
        "earlier in this conversation, such as appointment slots or availability, may have "
        "changed since.\n"
        "Treat earlier slot offers as possibly out of date, and check availability again "
        "before booking or rescheduling anything, even if the patient's message only "
        "confirms an earlier offer.\n"
        "Do not mention this note to the patient.\n"
        "</stale_context>"
    )
