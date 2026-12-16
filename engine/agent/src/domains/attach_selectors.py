"""The attach selectors a subagent definition can name (`SubagentDef.attach_selector`).

A domain's subagents are data (a Domain row), so a selector is named there and resolved
here, to code. A name that is not in this table is a typo, not a feature: generic_plugin
logs it and attaches everything, rather than failing every turn of the domain.
"""

from __future__ import annotations

from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from src.agents.attached_tool_results import AttachSelector

ATTACH_SELECTORS: dict[str, AttachSelector] = {
}
