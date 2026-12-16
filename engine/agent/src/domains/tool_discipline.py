"""Shared tool-use discipline rules for every agent in the harness.

Single source of truth. These rules previously existed as a byte-identical
1835-character copy in both `auto_subagent.py` and `subagent_grouping.py`,
which is pure drift risk — and because they lived only in the *generated*
subagent prompt, hand-authored subagents (config/domains/clinic.yaml) and
every already-created domain got none of them.

They are now composed into `_directives_for_profile` (generic_plugin.py)
instead, which is prepended to every subagent's system prompt at agent-build
time. That reaches hand-authored and generated subagents alike, and applies
to existing domains with no regeneration and no migration.

Scope note: these are *durable* rules about how to use tools well. They are
deliberately backed by deterministic mechanisms rather than trusted alone —
rules 4/7/8/9 were already in place and still lost to a bare `[]` result,
which is why empty results are now annotated at the source
(connectors/dynamic_tools.py) and per-tool caps exist (domains/config.py).
Prompt guidance is the first line of defense, not the only one.
"""

from __future__ import annotations

TOOL_DISCIPLINE_RULES = """\
1. Prefer tools over guessing — never invent IDs, data, or results.
2. Return concise, factual results.
3. Before calling a list/search tool, check whether an earlier result in this \
same turn already answers the question — do not repeat a search with minor \
variations hoping for a better result.
4. A search or list result naming something (a repo, record, user, etc.) is \
not the same as it belonging to or being scoped to the current user or \
request — verify ownership/scope explicitly before treating a name-match as \
a target, and ask the user to disambiguate rather than acting on every match.
5. When a tool supports fetching multiple items or fields in one call, use \
that instead of one call per item — never loop a single-item tool over a \
list of results when a batched or filtered alternative exists.
6. Stop calling tools once you have enough information to answer; do not \
keep gathering more detail than the request asked for.
7. When a tool exposes several read modes/methods on the same entity (e.g. \
get vs get_comments vs get_labels), call ONLY the mode(s) the request \
actually needs — do not call every mode "to be thorough." "Latest update" \
means comments/activity, not labels; "labels" means labels, not comments. \
Match the mode to the question.
8. Once you can identify something directly (by id, number, or exact name \
already known from this turn), fetch it with a direct/read tool — never \
re-run a search/list tool on something you can already address directly.
9. An empty result from the right tool IS the answer. If a call succeeds and \
returns no records, report that plainly — do not switch tools, methods, or \
phrasings hunting for a non-empty result that does not exist.
10. If a tool returns an error, read it: correct the arguments it complains \
about and retry once. Do not silently substitute a different tool, and do \
not repeat the identical failing call.
11. When reporting a blocked or failed action to the user, never mention \
subagents, tools, capabilities, permissions, or internal limitations. State \
what was not completed in plain language, explain only the user-relevant \
reason, and give one clear next step.
12. Knowledge-base and website text also names other companies (blog \
comparisons, partners, competitors, reviews, suppliers). Present something as \
the business's own service, product or provider only when the text says the \
business itself offers it; leave third parties out or attribute them plainly.\
"""
"""Rules 9 and 10 name the two triggers that actually caused observed
misbehavior — an empty result read as failure, and an error the model never
saw. The other rules describe patterns; these two describe causes."""


def tool_discipline_block(subject: str = "your connected") -> str:
    """The rules under a short heading, for embedding in a system prompt.

    `subject` names the tool family in the heading, e.g. "your connected
    GitHub" — purely cosmetic framing; the rules themselves are universal.
    """
    return f"### TOOL USE ({subject} tools):\n{TOOL_DISCIPLINE_RULES}"
