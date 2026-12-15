"""Wrapper-plugin management: map a backend onto the standard tool contract,
live, no restart.

A wrapper is what lets a domain declare `create_appointment` instead of
whatever its backend calls it — so one set of subagents and prompts drives any
conforming backend. These routes are the admin path for authoring that
mapping, with conformance checked against the connector's LIVE catalog before
anything is stored (a typo'd backend name is caught here rather than surfacing
as an agent mysteriously lacking a capability mid-conversation).
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select

from src.api.deps import CurrentUser, SessionDep, require_super_admin
from src.connectors.registry import ConnectorClient, UnknownConnectorError, connector_registry
from src.core.llm import get_chat_model
from src.domains.config_audit import record_config_audit
from src.domains.registry import domain_registry
from src.models.plugin import PluginDefinition
from src.plugins.conformance import check_conformance
from src.plugins.loader import plugin_def_from_row, register_db_plugin
from src.plugins.registry import plugin_registry
from src.plugins.schema import WrapperPluginDef
from src.plugins.standard import get_standard_catalog
from src.schemas.plugins import (
    AutoMapRequest,
    AutoMapResponse,
    ConformanceResponse,
    PluginCreateRequest,
    PluginDetailResponse,
    PluginSummaryResponse,
    PluginUpdateRequest,
    StandardCatalogResponse,
    StandardToolOut,
    SuggestedMapping,
)

router = APIRouter(prefix="/plugins", tags=["plugins"], dependencies=[Depends(require_super_admin)])

# Wrappers aren't domain-scoped, but DomainConfigAudit.domain is non-nullable —
# "" reads as harness-level and keeps every config mutation in one trail.
_AUDIT_DOMAIN = ""

log = structlog.get_logger(__name__)


def _summary(row: PluginDefinition) -> PluginSummaryResponse:
    return PluginSummaryResponse(
        id=row.id,
        name=row.name,
        connector=row.connector,
        mapped_count=len(row.tool_map or {}),
        custom_count=len(row.custom_tools or []),
        gated_tools=list(row.gated_tools or []),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _detail(row: PluginDefinition) -> PluginDetailResponse:
    return PluginDetailResponse(
        **_summary(row).model_dump(),
        tool_map=row.tool_map or {},
        custom_tools=row.custom_tools or [],
    )


def _resolve_connector_or_400(name: str) -> ConnectorClient:
    try:
        return connector_registry.resolve(name)
    except UnknownConnectorError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


def _definition_or_400(**kwargs: object) -> WrapperPluginDef:
    """Schema validation (core coverage, gated names) as a 400 rather than a
    500 — these are all admin-input problems, not server faults."""
    try:
        return WrapperPluginDef(**kwargs)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.get("/standard-catalog", summary="The standard tool contract wrappers map onto")
async def get_catalog() -> StandardCatalogResponse:
    catalog = get_standard_catalog()
    return StandardCatalogResponse(
        version=catalog.version,
        tools=[
            StandardToolOut(
                name=t.name,
                tier=t.tier,
                summary=t.summary,
                description=t.description,
                gated=t.gated,
                required_arguments=t.required_arguments,
            )
            for t in catalog.tools
        ],
    )


_AUTO_MAP_PROMPT = """\
You are matching one backend's MCP tools onto a fixed standard contract.

STANDARD TOOLS (what the agent will call):
{standard}

BACKEND TOOLS (what this server actually exposes):
{backend}

Match each standard tool to the ONE backend tool that performs that action.

Rules:
- Match on what the tool DOES, not on name similarity. `list_calendar_slots`
  is availability; `list_booking_status_refs` is a reference lookup and matches
  nothing.
- A backend tool may serve at most one standard tool.
- Omit a standard tool entirely rather than forcing a poor match. A wrong
  mapping on a write (create/reschedule/cancel) is worse than no mapping —
  it books, moves or cancels the wrong thing against a real system.
- The standard names an INTENT; the backend chooses the mechanism. A backend
  that hard-deletes still serves `cancel_appointment`, and one that patches a
  record still serves `reschedule_appointment`. Do not skip a match only
  because the implementation differs from the wording.
- confidence: "high" when the action is unmistakable, "low" when you are
  guessing from the name alone.

Return ONLY a JSON array, no prose:
[{{"standard_tool": "...", "backend_tool": "...", "confidence": "high|medium|low",
   "reason": "short"}}]
"""


# Keyed on the connector's actual tool list, so a backend that gains or loses a
# tool re-maps automatically rather than serving a stale answer. Small and
# bounded: mapping is an occasional admin action, and an admin who clicks the
# button twice while adjusting a name shouldn't pay for the model twice.
_AUTO_MAP_CACHE: dict[str, list[dict[str, Any]]] = {}
_AUTO_MAP_CACHE_MAX = 32


def _auto_map_cache_key(connector: str, backend_names: list[str]) -> str:
    digest = hashlib.sha256("|".join(sorted(backend_names)).encode()).hexdigest()[:16]
    return f"{connector}:{digest}"


def _remember_auto_map(key: str, suggestions: list[dict[str, Any]]) -> None:
    if len(_AUTO_MAP_CACHE) >= _AUTO_MAP_CACHE_MAX:
        _AUTO_MAP_CACHE.pop(next(iter(_AUTO_MAP_CACHE)))
    _AUTO_MAP_CACHE[key] = suggestions


@router.post("/auto-map", summary="Propose a tool mapping for a connector using the LLM")
async def auto_map(request: AutoMapRequest, _user: CurrentUser) -> AutoMapResponse:
    """Draft a wrapper mapping by matching a backend's live catalog against the
    standard contract.

    Deliberately returns a proposal and writes nothing: the UI fills the form
    with it and the admin edits before saving. Every suggestion is validated
    against both the contract and the live catalog here, so a hallucinated
    tool name can never reach the form.
    """
    client = _resolve_connector_or_400(request.connector)
    catalog = await client.list_tools()
    backend_names = [t["name"] for t in catalog if t.get("name")]
    standard = get_standard_catalog()

    # A server built with mcp-server-kit already uses standard names, so an
    # exact match needs no model at all. When every standard tool matches by
    # name the LLM call is skipped entirely — the common case for servers we
    # build costs nothing.
    exact = {n: n for n in standard.names if n in backend_names}
    remaining_standard = [t for t in standard.tools if t.name not in exact]
    remaining_backend = [t for t in catalog if t.get("name") and t["name"] not in exact]

    suggestions: list[dict[str, Any]] = []
    if remaining_standard and remaining_backend:
        cache_key = _auto_map_cache_key(request.connector, backend_names)
        cached = _AUTO_MAP_CACHE.get(cache_key)
        if cached is not None:
            suggestions = cached
        else:
            prompt = _AUTO_MAP_PROMPT.format(
                standard="\n".join(
                    f"- {t.name} ({t.tier}): {t.summary or t.description[:110]}"
                    for t in remaining_standard
                ),
                backend="\n".join(
                    f"- {t['name']}: {(t.get('description') or '')[:110]}"
                    for t in remaining_backend
                ),
            )
            try:
                # temperature=0: this is a matching task with a right answer,
                # not a creative one, and a stable result makes the cache and
                # any repeat run consistent.
                reply = await get_chat_model(temperature=0).ainvoke(prompt)
                suggestions = _parse_suggestions(str(reply.content))
            except Exception as exc:
                log.exception("auto_map_failed", connector=request.connector)
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail=f"could not generate a mapping: {exc}",
                ) from exc
            _remember_auto_map(cache_key, suggestions)

    # Exact matches are certain, so they bypass the model's confidence scale.
    suggestions = [
        {"standard_tool": n, "backend_tool": n, "confidence": "high", "reason": "exact name match"}
        for n in exact
    ] + suggestions

    # Trust nothing the model returned: keep only suggestions naming a real
    # standard tool and a tool this connector actually exposes, one backend
    # tool at most once.
    valid: list[SuggestedMapping] = []
    claimed: set[str] = set()
    for item in suggestions:
        std, backend = str(item.get("standard_tool") or ""), str(item.get("backend_tool") or "")
        if std not in standard.names or backend not in backend_names:
            continue
        if backend in claimed or any(v.standard_tool == std for v in valid):
            continue
        claimed.add(backend)
        valid.append(
            SuggestedMapping(
                standard_tool=std,
                backend_tool=backend,
                confidence=str(item.get("confidence") or "medium").lower(),
                reason=str(item.get("reason") or "")[:200],
            )
        )

    mapped_standard = {v.standard_tool for v in valid}
    return AutoMapResponse(
        connector=request.connector,
        mapped=valid,
        unmapped_standard=[n for n in standard.names if n not in mapped_standard],
        suggested_custom=[n for n in backend_names if n not in claimed],
    )


def _parse_suggestions(raw: str) -> list[dict[str, Any]]:
    """Pull the JSON array out of the reply, tolerating ```json fences and
    surrounding prose — models add both despite instructions."""
    text = raw.strip()
    if "```" in text:
        text = text.split("```")[1].removeprefix("json").strip()
    start, end = text.find("["), text.rfind("]")
    if start == -1 or end == -1:
        raise ValueError(f"no JSON array in model reply: {raw[:200]}")
    parsed = json.loads(text[start : end + 1])
    return [p for p in parsed if isinstance(p, dict)]


@router.get("", summary="List wrapper plugins")
async def list_plugins(_user: CurrentUser, session: SessionDep) -> list[PluginSummaryResponse]:
    result = await session.execute(select(PluginDefinition).order_by(PluginDefinition.name))
    rows = list(result.scalars().all())

    # Self-heal the registry, exactly as the connector list does. A plugin
    # written by another worker (the Dockerfile runs --workers 4) or by an
    # earlier process is in the database but absent from *this* process's
    # registry until a restart. The gap is invisible here — the plugin lists
    # fine — but creating a domain against it fails with "unknown plugin".
    known = set(plugin_registry.names())
    for row in rows:
        if row.name not in known:
            log.info("plugin_registry_backfilled", plugin=row.name)
            register_db_plugin(row)

    return [_summary(row) for row in rows]


@router.get("/{plugin_id}", summary="Get one wrapper plugin's full mapping")
async def get_plugin(
    plugin_id: str, _user: CurrentUser, session: SessionDep
) -> PluginDetailResponse:
    row = await session.get(PluginDefinition, plugin_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="plugin not found")
    return _detail(row)


@router.post("", summary="Create a wrapper plugin")
async def create_plugin(
    request: PluginCreateRequest, user: CurrentUser, session: SessionDep
) -> PluginDetailResponse:
    if request.name in plugin_registry.names():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a plugin named {request.name!r} already exists",
        )

    client = _resolve_connector_or_400(request.connector)
    definition = _definition_or_400(
        name=request.name,
        connector=request.connector,
        tool_map={k: v.model_dump() for k, v in request.tool_map.items()},
        custom_tools=[c.model_dump() for c in request.custom_tools],
        gated_tools=list(request.gated_tools),
    )

    # Live check: catches a backend tool that doesn't exist before the mapping
    # is ever used by a domain.
    report = await check_conformance(definition, client)
    if not report.ok:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=report.error_detail())

    row = PluginDefinition(
        name=request.name,
        connector=request.connector,
        tool_map={k: v.model_dump() for k, v in request.tool_map.items()},
        custom_tools=[c.model_dump() for c in request.custom_tools],
        gated_tools=list(request.gated_tools),
        created_by_user_id=user.id,
    )
    session.add(row)
    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="plugin",
        resource_id=request.name,
        action="create",
        after={"connector": request.connector, "mapped": sorted(request.tool_map)},
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(row)

    register_db_plugin(row)
    return _detail(row)


@router.put("/{plugin_id}", summary="Replace a wrapper plugin's mapping")
async def update_plugin(
    plugin_id: str, request: PluginUpdateRequest, user: CurrentUser, session: SessionDep
) -> PluginDetailResponse:
    row = await session.get(PluginDefinition, plugin_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="plugin not found")

    before = {"connector": row.connector, "mapped": sorted(row.tool_map or {})}

    connector = request.connector if request.connector is not None else row.connector
    tool_map = (
        {k: v.model_dump() for k, v in request.tool_map.items()}
        if request.tool_map is not None
        else (row.tool_map or {})
    )
    custom = (
        [c.model_dump() for c in request.custom_tools]
        if request.custom_tools is not None
        else (row.custom_tools or [])
    )
    gated = request.gated_tools if request.gated_tools is not None else list(row.gated_tools or [])

    client = _resolve_connector_or_400(connector)
    definition = _definition_or_400(
        name=row.name,
        connector=connector,
        tool_map=tool_map,
        custom_tools=custom,
        gated_tools=gated,
    )
    report = await check_conformance(definition, client)
    if not report.ok:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=report.error_detail())

    row.connector = connector
    row.tool_map = tool_map
    row.custom_tools = custom
    row.gated_tools = gated

    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="plugin",
        resource_id=row.name,
        action="update",
        before=before,
        after={"connector": connector, "mapped": sorted(tool_map)},
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(row)

    # Re-register so domains pick up the new mapping without a restart.
    register_db_plugin(row)
    return _detail(row)


@router.get(
    "/{plugin_id}/conformance", summary="Check a wrapper against its connector's live catalog"
)
async def get_conformance(
    plugin_id: str, _user: CurrentUser, session: SessionDep
) -> ConformanceResponse:
    """Re-checked on demand rather than cached: a backend can add or remove
    tools at any time, so a wrapper that conformed at creation may not now."""
    row = await session.get(PluginDefinition, plugin_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="plugin not found")

    client = _resolve_connector_or_400(row.connector)
    report = await check_conformance(plugin_def_from_row(row), client)
    return ConformanceResponse(
        plugin=report.plugin,
        connector=report.connector,
        ok=report.ok,
        mapped=report.mapped,
        custom=report.custom,
        missing_core=report.missing_core,
        unknown_backend_tools=report.unknown_backend_tools,
        unmapped_optional=report.unmapped_optional,
    )


def _referencing_domains(plugin_name: str) -> list[str]:
    """Live domains using this wrapper — checked against the registry rather
    than the Domain table so YAML domains count too."""
    referencing = []
    for name in domain_registry.names():
        plugin = domain_registry.resolve(name)
        definition = getattr(plugin, "_definition", None)
        if getattr(definition, "plugin", None) == plugin_name:
            referencing.append(name)
    return referencing


@router.delete("/{plugin_id}", summary="Delete a wrapper plugin")
async def delete_plugin(plugin_id: str, user: CurrentUser, session: SessionDep) -> None:
    row = await session.get(PluginDefinition, plugin_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="plugin not found")

    referencing = _referencing_domains(row.name)
    if referencing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"plugin {row.name!r} is still used by domain(s): {referencing}; "
                "repoint or delete those domains first"
            ),
        )

    await record_config_audit(
        session,
        domain=_AUDIT_DOMAIN,
        resource_type="plugin",
        resource_id=row.name,
        action="delete",
        before={"connector": row.connector, "mapped": sorted(row.tool_map or {})},
        user_id=user.id,
    )
    await session.delete(row)
    await session.commit()
    plugin_registry.unregister(row.name)
