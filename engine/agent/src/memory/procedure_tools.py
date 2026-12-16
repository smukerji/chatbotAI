"""Tools exposing procedural memory (src/memory/procedural.py) to an agent.

`propose_procedure_update` is the only write path — it is meant to be added
to a subagent's tools *and* named in that subagent's `interrupt_on`, exactly
like booking-mutation-agent gates create_booking/update_booking/delete_booking.
The tool itself does not check whether it was actually confirmed; that
enforcement lives entirely in deepagents' own HumanInTheLoopMiddleware via
interrupt_on — this module only supplies the callable and its schema.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from langchain_core.tools import StructuredTool

from src.memory.procedural import get_procedure, write_procedure

if TYPE_CHECKING:
    from langgraph.store.base import BaseStore

PROPOSE_PROCEDURE_UPDATE_TOOL = "propose_procedure_update"
GET_PROCEDURE_TOOL = "get_procedure"


def build_procedure_tools(store: BaseStore, *, domain: str) -> list[StructuredTool]:
    """One read tool (ungated — reading a procedure carries none of the
    blast-radius risk a write does) and one write tool (meant to be named in
    the calling subagent's interrupt_on)."""

    async def _get(key: str) -> str:
        version = await get_procedure(store, domain=domain, key=key)
        if version is None:
            return f"No procedural memory recorded yet for {key!r} in domain {domain!r}."
        return version.text

    async def _propose(key: str, text: str, note: str = "") -> str:
        version = await write_procedure(store, domain=domain, key=key, text=text, note=note or None)
        return f"Procedure {key!r} updated (recorded at {version.created_at})."

    return [
        StructuredTool.from_function(
            coroutine=_get,
            name=GET_PROCEDURE_TOOL,
            description=(
                "Read the current agent-learned procedure/how-to guidance for a "
                "named task in this domain (e.g. 'booking-flow'). Returns free "
                "text describing the current best-known approach, or a message "
                "saying none exists yet."
            ),
            args_schema=_get_schema(),
        ),
        StructuredTool.from_function(
            coroutine=_propose,
            name=PROPOSE_PROCEDURE_UPDATE_TOOL,
            description=(
                "Propose an update to the agent-learned procedure for a named "
                "task in this domain — e.g. after learning a better way to "
                "handle a case. Requires human confirmation before it actually "
                "persists; the new version never overwrites history, it is "
                "appended alongside prior versions."
            ),
            args_schema=_propose_schema(),
        ),
    ]


def _get_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "key": {
                "type": "string",
                "description": "Short slug identifying the procedure, e.g. 'booking-flow'.",
            }
        },
        "required": ["key"],
    }


def _propose_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "key": {
                "type": "string",
                "description": "Short slug identifying the procedure, e.g. 'booking-flow'.",
            },
            "text": {
                "type": "string",
                "description": "The full updated how-to guidance text.",
            },
            "note": {
                "type": "string",
                "description": "Optional short reason for this revision.",
            },
        },
        "required": ["key", "text"],
    }
