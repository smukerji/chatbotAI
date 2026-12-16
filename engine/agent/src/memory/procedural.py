"""Procedural memory: agent-updatable "how to do a task" guidance, distinct
from the static skills/*.md files a domain ships with. Where a skill file is
authored once by a developer and only changes via a code/config deploy,
procedural memory is meant to be refined over time by the agent itself as it
learns better ways to do a task — e.g. "always confirm insurance coverage
before booking" learned after a real booking mistake.

Backed by the same shared BaseStore long-term memory already uses (no new
infrastructure), under namespace (domain, "procedure"), keyed by a short slug
per procedure (e.g. "booking-flow"). Every write is versioned — never
overwritten in place — so a bad update can be inspected/rolled back rather
than silently and irreversibly degrading every future session that reads it.

Writes are human-gated (see procedure_tools.py's propose_update_procedure,
wired through SubAgent.interrupt_on the same way booking-mutation-agent gates
create_booking/update_booking/delete_booking): a single bad procedural write
would silently affect every future user/session in the domain, not just the
current conversation, so it gets the same confirmation-before-persist
treatment as a real-world state mutation.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from langgraph.store.base import BaseStore

_NAMESPACE_KIND = "procedure"


@dataclass
class ProcedureVersion:
    text: str
    created_at: float
    note: str | None = None
    """Optional short reason for this revision, e.g. 'learned after a booking
    mistake where insurance wasn't checked first' — helps a human reviewing
    history understand why the procedure changed, not just that it did."""

    def to_dict(self) -> dict[str, Any]:
        return {"text": self.text, "created_at": self.created_at, "note": self.note}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ProcedureVersion:
        return cls(text=data["text"], created_at=data["created_at"], note=data.get("note"))


def _namespace(domain: str) -> tuple[str, str]:
    return (domain, _NAMESPACE_KIND)


async def get_procedure(store: BaseStore, *, domain: str, key: str) -> ProcedureVersion | None:
    """The current (latest) version of a procedure, or None if it has never
    been written — callers should fall back to a domain's static skill file
    in that case, not treat it as an error."""
    item = await store.aget(_namespace(domain), key)
    if item is None:
        return None
    return ProcedureVersion.from_dict(item.value["current"])


async def list_procedure_history(
    store: BaseStore, *, domain: str, key: str
) -> list[ProcedureVersion]:
    """Full version history, oldest first — the audit trail a human uses to
    decide whether to roll back a bad update."""
    item = await store.aget(_namespace(domain), key)
    if item is None:
        return []
    return [ProcedureVersion.from_dict(v) for v in item.value["history"]]


async def write_procedure(
    store: BaseStore, *, domain: str, key: str, text: str, note: str | None = None
) -> ProcedureVersion:
    """Append a new version and make it current. Never overwrites — the prior
    current version moves into history. Callers are expected to have already
    passed this through a human-in-the-loop confirmation gate (see
    procedure_tools.py); this function itself does no gating, so it's also
    reusable directly by an admin/ops path that doesn't go through chat."""
    existing = await store.aget(_namespace(domain), key)
    history: list[dict[str, Any]] = list(existing.value["history"]) if existing else []
    if existing is not None:
        history.append(existing.value["current"])

    version = ProcedureVersion(text=text, created_at=time.time(), note=note)
    await store.aput(
        _namespace(domain),
        key,
        {"current": version.to_dict(), "history": history},
    )
    return version


async def rollback_procedure(
    store: BaseStore, *, domain: str, key: str, to_index: int
) -> ProcedureVersion:
    """Roll back to a specific history entry (0-indexed, oldest first) by
    making it current again — implemented as a new write (so the rollback
    itself is auditable in history too), not a destructive history edit."""
    history = await list_procedure_history(store, domain=domain, key=key)
    if not 0 <= to_index < len(history):
        raise IndexError(f"no history entry {to_index} for procedure {domain}/{key}")

    target = history[to_index]
    return await write_procedure(
        store,
        domain=domain,
        key=key,
        text=target.text,
        note=f"rolled back to version {to_index}",
    )
