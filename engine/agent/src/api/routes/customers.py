"""Customer memory API for the Torri app (engine key, scoped to one linked bot).

The app's Customers tab (owner-only, enforced by the app) calls these:
  GET    /engine/bots/{bot_id}/customers                      list + search
  GET    /engine/bots/{bot_id}/customers/{id}                 detail + timeline
  PATCH  /engine/bots/{bot_id}/customers/{id}                 name / tags / summary
  DELETE /engine/bots/{bot_id}/customers/{id}?erase_conversations=
  POST   /engine/bots/{bot_id}/customers/{id}/notes           owner adds a fact
  PATCH  /engine/bots/{bot_id}/customers/{id}/notes/{note}    edit
  DELETE /engine/bots/{bot_id}/customers/{id}/notes/{note}
  POST   /engine/bots/{bot_id}/customers/{id}/open-items/{note}/resolve   mark done
  DELETE /engine/bots/{bot_id}/customers/{id}/identities/{identity}
  POST   /engine/bots/{bot_id}/customers/{id}/merge           {other_id}
  POST   /engine/bots/{bot_id}/customers/merges/{merge}/undo
"""

from __future__ import annotations

from typing import Annotated, Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from src.api.deps import SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.api.routes.engine import _bot_domain, require_engine_key
from src.services import customer_admin
from src.services.customers import CustomerError, undo_merge

log = structlog.get_logger(__name__)

router = APIRouter(
    prefix="/engine/bots/{bot_id}/customers",
    tags=["engine", "customers"],
    dependencies=[Depends(require_engine_key)],
)

_NOT_FOUND = "customer not found"


@router.get("", summary="Customers this bot knows (newest activity first)")
async def list_customers(
    bot_id: str,
    session: SessionDep,
    q: Annotated[str, Query(max_length=120)] = "",
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    return await customer_admin.list_customers(session, domain.id, q=q, limit=limit, offset=offset)


@router.get("/{customer_id}", summary="One customer: contact details, notes, merges, timeline")
async def get_customer(bot_id: str, customer_id: str, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    detail = await customer_admin.customer_detail(session, domain.id, customer_id)
    if detail is None:
        raise HTTPException(404, _NOT_FOUND)
    return detail


class CustomerUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=255)
    tags: list[Annotated[str, Field(max_length=40)]] | None = Field(default=None, max_length=20)
    summary: str | None = Field(default=None, max_length=2000)


@router.patch("/{customer_id}", summary="Edit name, tags or summary")
async def update_customer(bot_id: str, customer_id: str, body: CustomerUpdate, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    customer = await customer_admin.update_customer(
        session, domain.id, customer_id,
        display_name=body.display_name, tags=body.tags, summary=body.summary,
    )
    if customer is None:
        raise HTTPException(404, _NOT_FOUND)
    await session.commit()
    return {"id": customer.id, "display_name": customer.display_name, "tags": customer.tags, "summary": customer.summary}


@router.delete("/{customer_id}", summary="Forget a customer (optionally their chats too)")
async def delete_customer(
    bot_id: str,
    customer_id: str,
    session: SessionDep,
    request: Request,
    erase_conversations: bool = False,
) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    deleted, sessions = await customer_admin.forget_customer(
        session, domain.id, customer_id, erase_conversations=erase_conversations
    )
    if not deleted:
        raise HTTPException(404, _NOT_FOUND)
    await session.commit()
    # The agent keeps its own copy of each chat (LangGraph thread); drop it too.
    erased_threads = 0
    runtime = getattr(request.app.state, "agent_runtime", None)
    checkpointer = getattr(runtime, "checkpointer", None) if runtime is not None else None
    for sid in sessions:
        try:
            if checkpointer is not None and hasattr(checkpointer, "adelete_thread"):
                await checkpointer.adelete_thread(sid)
                erased_threads += 1
        except Exception as exc:  # transcript rows are already gone; report, don't fail
            log.warning("customer_thread_erase_failed", error=str(exc)[:200])
    return {"deleted": True, "conversations_erased": len(sessions), "agent_threads_erased": erased_threads}


class NoteIn(BaseModel):
    text: str = Field(min_length=1, max_length=300)


@router.post("/{customer_id}/notes", summary="Add a fact about the customer", status_code=201)
async def add_note(bot_id: str, customer_id: str, body: NoteIn, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    note = await customer_admin.add_owner_note(session, domain.id, customer_id, body.text)
    if note is None:
        raise HTTPException(404, _NOT_FOUND)
    await session.commit()
    return customer_admin._note_out(note)


@router.patch("/{customer_id}/notes/{note_id}", summary="Edit a note")
async def edit_note(bot_id: str, customer_id: str, note_id: str, body: NoteIn, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    note = await customer_admin.edit_note(session, domain.id, customer_id, note_id, body.text)
    if note is None:
        raise HTTPException(404, "note not found")
    await session.commit()
    return customer_admin._note_out(note)


@router.post("/{customer_id}/open-items/{note_id}/resolve", summary="Mark an open item done")
async def resolve_open_item(bot_id: str, customer_id: str, note_id: str, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    note = await customer_admin.resolve_open_item(session, domain.id, customer_id, note_id)
    if note is None:
        raise HTTPException(404, "open item not found")
    await session.commit()
    return {"id": note.id, "resolved_at": customer_admin._iso(note.resolved_at)}


@router.delete("/{customer_id}/notes/{note_id}", summary="Delete a note", status_code=204)
async def delete_note(bot_id: str, customer_id: str, note_id: str, session: SessionDep) -> None:
    domain = await _bot_domain(session, bot_id)
    if not await customer_admin.delete_note(session, domain.id, customer_id, note_id):
        raise HTTPException(404, "note not found")
    await session.commit()


@router.delete(
    "/{customer_id}/identities/{identity_id}", summary="Remove a wrong phone/email", status_code=204
)
async def remove_identity(bot_id: str, customer_id: str, identity_id: str, session: SessionDep) -> None:
    domain = await _bot_domain(session, bot_id)
    if not await customer_admin.remove_identity(session, domain.id, customer_id, identity_id):
        raise HTTPException(404, "contact detail not found")
    await session.commit()


class MergeIn(BaseModel):
    other_id: str = Field(min_length=1, max_length=36)


@router.post("/{customer_id}/merge", summary="Merge another customer into this one")
async def merge(bot_id: str, customer_id: str, body: MergeIn, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    try:
        log_row = await customer_admin.owner_merge(session, domain.id, customer_id, body.other_id)
    except CustomerError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    if log_row is None:
        raise HTTPException(404, _NOT_FOUND)
    await session.commit()
    return {"merge_id": log_row.id, "kept_id": log_row.kept_id, "merged_id": log_row.merged_id}


@router.post("/merges/{merge_id}/undo", summary="Split a wrong merge")
async def undo(bot_id: str, merge_id: str, session: SessionDep) -> dict[str, Any]:
    domain = await _bot_domain(session, bot_id)
    try:
        restored = await undo_merge(session, domain.id, merge_id)
    except CustomerError as exc:
        code = 404 if "not found" in str(exc) else status.HTTP_409_CONFLICT
        raise HTTPException(code, str(exc)) from exc
    await session.commit()
    return {"restored_id": restored.id}
