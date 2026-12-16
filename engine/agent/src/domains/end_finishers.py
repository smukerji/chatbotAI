"""The end finishers a subagent definition can name (`SubagentDef.end_finisher`).

A domain's subagents are data (a Domain row), so a finisher is named there and resolved
here, to code. A name that is not in this table is a typo, not a feature: generic_plugin
logs it and leaves the subagent writing its own report, rather than failing every turn of
the domain.
"""

from __future__ import annotations

from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from src.agents.end_on_tool_success import EndFinisher

END_FINISHERS: dict[str, EndFinisher] = {
}
