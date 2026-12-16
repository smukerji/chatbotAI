"""Domain-scoped skill/rule CRUD — a domain_admin manages only their
assigned domain(s)' skills/rules; a super_admin manages any domain.

`domain` is a path param, not a body field (unlike /chat, where domain has
to live in the body since it's part of a bigger request) — this lets each
route depend on a per-request domain check via `_domain_scope`, which reads
the path param through FastAPI's own injection rather than needing the
domain known at route-registration time (require_domain_admin("support")
only works for a fixed domain; here the domain varies per request).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import APIRouter, File, HTTPException, Request, UploadFile, status
from sqlalchemy import select
from sqlalchemy.orm.attributes import flag_modified

from src.api.deps import (  # noqa: TC001 - FastAPI needs these real at runtime
    CurrentUser,
    SessionDep,
)
from src.connectors.registry import connector_registry
from src.core.llm_catalog import harness_defaults, validate_llm_selection
from src.domains.common_agent import (
    COMMON_AGENT_DESCRIPTION,
    COMMON_AGENT_NAME,
)
from src.domains.config_audit import record_config_audit
from src.domains.loader import register_db_domain
from src.domains.registry import domain_registry
from src.models.domain import Domain
from src.models.domain_catalog_connection import DomainCatalogConnection
from src.models.domain_config import (
    DomainCommonAgentConfig,
    DomainConfigAudit,
    DomainGuardrailOverride,
    DomainInlineToolConfig,
    DomainLLMConfigOverride,
    DomainRule,
    DomainSkill,
    SubagentConnectorOverride,
    SubagentEnabledOverride,
    SubagentPromptOverride,
)
from src.schemas.domain_config import (
    CommonAgentSummary,
    CommonAgentUpdateRequest,
    ConnectorSummary,
    DomainConfigAuditEntry,
    DomainDetailResponse,
    GuardrailSummary,
    GuardrailUpdateRequest,
    InlineToolConfigUpdateRequest,
    InlineToolSummary,
    LLMConfigSummary,
    LLMConfigUpdateRequest,
    RuleCreateRequest,
    RuleResponse,
    RuleUpdateRequest,
    SkillAnalyzeRecordingRequest,
    SkillAnalyzeRecordingResponse,
    SkillCreateRequest,
    SkillResponse,
    SkillUpdateRequest,
    SkillZipErrorEntry,
    SkillZipImportResponse,
    SkillZipSkipEntry,
    SubagentConnectorRefOut,
    SubagentConnectorResponse,
    SubagentConnectorUpdateRequest,
    SubagentEnabledResponse,
    SubagentEnabledUpdateRequest,
    SubagentPromptResponse,
    SubagentPromptUpdateRequest,
)
from src.skills.recorder_analyze import RecordingAnalyzeError, analyze_recording
from src.skills.zip_import import (
    MAX_ZIP_BYTES,
    SkillZipImportError,
    parse_skills_zip,
)
from src.tools.builtins import ALWAYS_ON_TOOLS, BUILTIN_TOOLS
from src.tools.policy import ALWAYS_ON_TOOL_NAMES

if TYPE_CHECKING:
    from src.domains.schema import SubagentDef

router = APIRouter(prefix="/domains/{domain}", tags=["domain-config"])


def _require_known_domain(domain: str) -> None:
    if domain not in domain_registry.names():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown domain {domain!r}; registered: {domain_registry.names()}",
        )


def _domain_inline_allowlist(domain: str) -> list[str]:
    """DomainDef.inline_tools for a registered plugin (empty = always-on only)."""
    plugin = domain_registry.resolve(domain)
    definition = getattr(plugin, "_definition", None)
    if definition is None:
        return []
    return list(getattr(definition, "inline_tools", []) or [])


def _resolve_common_agent_enabled(
    domain: str,
    *,
    overlay: DomainCommonAgentConfig | None,
) -> bool:
    if overlay is not None:
        return bool(overlay.enabled)
    plugin = domain_registry.resolve(domain)
    definition = getattr(plugin, "_definition", None)
    return bool(getattr(definition, "common_agent_enabled", True))


def _inline_tool_enabled(
    tool_name: str,
    *,
    allowlist: list[str],
    cfg_row: DomainInlineToolConfig | None,
) -> bool:
    """Always-on is always on; opt-in tools require allowlist membership + overlay."""
    if tool_name in ALWAYS_ON_TOOL_NAMES:
        return True
    if tool_name not in allowlist:
        return False
    if cfg_row is not None:
        return bool(cfg_row.enabled)
    return True


def _require_scope(domain: str, user: CurrentUser) -> None:
    if not user.can_administer(domain):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"not authorized for domain {domain!r}",
        )


def _skill_response(skill: DomainSkill) -> SkillResponse:
    return SkillResponse(
        id=skill.id,
        domain=skill.domain,
        name=skill.name,
        description=skill.description,
        instructions=skill.instructions,
        enabled=skill.enabled,
        created_at=skill.created_at,
        updated_at=skill.updated_at,
    )


def _rule_response(rule: DomainRule) -> RuleResponse:
    return RuleResponse(
        id=rule.id,
        domain=rule.domain,
        name=rule.name,
        description=rule.description,
        condition=rule.condition,
        action=rule.action,
        enabled=rule.enabled,
        created_at=rule.created_at,
        updated_at=rule.updated_at,
    )


@router.get("/skills", summary="List a domain's skills")
async def list_skills(domain: str, user: CurrentUser, session: SessionDep) -> list[SkillResponse]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(DomainSkill).where(DomainSkill.domain == domain).order_by(DomainSkill.name)
    )
    return [_skill_response(s) for s in result.scalars().all()]


@router.post("/skills", summary="Create a skill for a domain")
async def create_skill(
    domain: str, request: SkillCreateRequest, user: CurrentUser, session: SessionDep
) -> SkillResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    skill = DomainSkill(domain=domain, **request.model_dump())
    session.add(skill)
    await session.flush()
    await record_config_audit(
        session,
        domain=domain,
        resource_type="skill",
        resource_id=skill.id,
        action="create",
        after=request,
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(skill)
    return _skill_response(skill)


@router.post(
    "/skills/analyze-recording",
    summary="Draft a skill from a screen recording (does not persist)",
)
async def analyze_skill_recording(
    domain: str,
    request: SkillAnalyzeRecordingRequest,
    user: CurrentUser,
) -> SkillAnalyzeRecordingResponse:
    """Browser Skill Recorder: analyze sampled frames + notes via the harness LLM.

    Does not write to ``domain_skills`` — the client reviews the draft and
    calls POST /skills to persist.
    """
    _require_known_domain(domain)
    _require_scope(domain, user)
    try:
        return await analyze_recording(request)
    except RecordingAnalyzeError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc


@router.post(
    "/skills/import-zip",
    summary="Import one or more SKILL.md packages from a zip into the skill library",
)
async def import_skills_zip(
    domain: str,
    user: CurrentUser,
    session: SessionDep,
    file: UploadFile = File(..., description="Zip archive containing SKILL.md packages"),
) -> SkillZipImportResponse:
    """Parse Agent Skills-style packages from a zip and create DomainSkill rows.

    Duplicate skill names in the domain are skipped (not overwritten).
    """
    _require_known_domain(domain)
    _require_scope(domain, user)

    filename = (file.filename or "").lower()
    if filename and not filename.endswith(".zip"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Upload a .zip file.",
        )

    data = await file.read(MAX_ZIP_BYTES + 1)
    if len(data) > MAX_ZIP_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Zip exceeds maximum size of {MAX_ZIP_BYTES // (1024 * 1024)} MB.",
        )

    try:
        parsed = parse_skills_zip(data)
    except SkillZipImportError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    existing = await session.execute(select(DomainSkill.name).where(DomainSkill.domain == domain))
    existing_names = {row[0] for row in existing.all()}

    created: list[SkillResponse] = []
    skipped: list[SkillZipSkipEntry] = []
    # Deduplicate within the same zip by name (first wins)
    seen_in_zip: set[str] = set()

    for item in parsed.drafts:
        draft = item.draft
        if draft.name in existing_names or draft.name in seen_in_zip:
            skipped.append(
                SkillZipSkipEntry(
                    name=draft.name,
                    reason="A skill with this name already exists in the domain "
                    "(or earlier in this zip); skipped to avoid overwrite.",
                )
            )
            continue
        skill = DomainSkill(domain=domain, **draft.model_dump())
        session.add(skill)
        await session.flush()
        await record_config_audit(
            session,
            domain=domain,
            resource_type="skill",
            resource_id=skill.id,
            action="create",
            after=draft,
            user_id=user.id,
        )
        await session.refresh(skill)
        created.append(_skill_response(skill))
        existing_names.add(draft.name)
        seen_in_zip.add(draft.name)

    await session.commit()

    return SkillZipImportResponse(
        created=created,
        skipped=skipped,
        errors=[SkillZipErrorEntry(path=p, reason=r) for p, r in parsed.errors],
    )


@router.put("/skills/{skill_id}", summary="Update a domain's skill")
async def update_skill(
    domain: str,
    skill_id: str,
    request: SkillUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> SkillResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    skill = await session.get(DomainSkill, skill_id)
    if skill is None or skill.domain != domain:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="skill not found")

    before = _skill_response(skill)
    for field, value in request.model_dump(exclude_unset=True).items():
        setattr(skill, field, value)
    await record_config_audit(
        session,
        domain=domain,
        resource_type="skill",
        resource_id=skill.id,
        action="update",
        before=before,
        after=_skill_response(skill),
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(skill)
    return _skill_response(skill)


@router.delete(
    "/skills/{skill_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Delete a domain's skill"
)
async def delete_skill(domain: str, skill_id: str, user: CurrentUser, session: SessionDep) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)
    skill = await session.get(DomainSkill, skill_id)
    if skill is None or skill.domain != domain:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="skill not found")
    await record_config_audit(
        session,
        domain=domain,
        resource_type="skill",
        resource_id=skill.id,
        action="delete",
        before=_skill_response(skill),
        user_id=user.id,
    )
    await session.delete(skill)
    await session.commit()


@router.get("/rules", summary="List a domain's rules")
async def list_rules(domain: str, user: CurrentUser, session: SessionDep) -> list[RuleResponse]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(DomainRule).where(DomainRule.domain == domain).order_by(DomainRule.name)
    )
    return [_rule_response(r) for r in result.scalars().all()]


@router.post("/rules", summary="Create a rule for a domain")
async def create_rule(
    domain: str, request: RuleCreateRequest, user: CurrentUser, session: SessionDep
) -> RuleResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    rule = DomainRule(domain=domain, **request.model_dump())
    session.add(rule)
    await session.flush()
    await record_config_audit(
        session,
        domain=domain,
        resource_type="rule",
        resource_id=rule.id,
        action="create",
        after=request,
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(rule)
    return _rule_response(rule)


@router.put("/rules/{rule_id}", summary="Update a domain's rule")
async def update_rule(
    domain: str,
    rule_id: str,
    request: RuleUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> RuleResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    rule = await session.get(DomainRule, rule_id)
    if rule is None or rule.domain != domain:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="rule not found")

    before = _rule_response(rule)
    for field, value in request.model_dump(exclude_unset=True).items():
        setattr(rule, field, value)
    await record_config_audit(
        session,
        domain=domain,
        resource_type="rule",
        resource_id=rule.id,
        action="update",
        before=before,
        after=_rule_response(rule),
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(rule)
    return _rule_response(rule)


@router.delete(
    "/rules/{rule_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Delete a domain's rule"
)
async def delete_rule(domain: str, rule_id: str, user: CurrentUser, session: SessionDep) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)
    rule = await session.get(DomainRule, rule_id)
    if rule is None or rule.domain != domain:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="rule not found")
    await record_config_audit(
        session,
        domain=domain,
        resource_type="rule",
        resource_id=rule.id,
        action="delete",
        before=_rule_response(rule),
        user_id=user.id,
    )
    await session.delete(rule)
    await session.commit()


def _require_subagent_definitions(domain: str) -> list[SubagentDef]:
    """Only ConfigDomainPlugin (YAML/DB config-driven domains) exposes
    subagent_definitions() — not part of the DomainPlugin Protocol since a
    hand-written plugin wouldn't have SubagentDefs to expose. Every domain
    registered today is config-driven, but this stays a graceful 404 rather
    than an AttributeError if that ever changes."""
    plugin = domain_registry.resolve(domain)
    get_defs = getattr(plugin, "subagent_definitions", None)
    if get_defs is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"domain {domain!r} does not support subagent prompt overrides",
        )
    return list(get_defs())


async def _subagent_prompt_responses(
    domain: str, session: SessionDep
) -> list[SubagentPromptResponse]:
    """Shared by /subagent-prompts and /detail so the default+override merge
    logic lives in exactly one place."""
    definitions = _require_subagent_definitions(domain)
    result = await session.execute(
        select(SubagentPromptOverride).where(SubagentPromptOverride.domain == domain)
    )
    overrides = {row.subagent_name: row.system_prompt for row in result.scalars().all()}
    enabled_result = await session.execute(
        select(SubagentEnabledOverride).where(SubagentEnabledOverride.domain == domain)
    )
    enabled_overrides = {row.subagent_name: row.enabled for row in enabled_result.scalars().all()}
    return [
        SubagentPromptResponse(
            name=s.name,
            description=s.description,
            default_system_prompt=s.system_prompt,
            override_system_prompt=overrides.get(s.name),
            tools=s.tools,
            interrupt_on=s.interrupt_on,
            procedural_memory=s.procedural_memory,
            enabled=enabled_overrides.get(s.name, True),
        )
        for s in definitions
    ]


@router.get(
    "/subagent-prompts", summary="List a domain's subagents with their default + override prompts"
)
async def list_subagent_prompts(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[SubagentPromptResponse]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    return await _subagent_prompt_responses(domain, session)


@router.put(
    "/subagent-prompts/{subagent_name}",
    summary="Set (or replace) a subagent's system_prompt override",
)
async def update_subagent_prompt(
    domain: str,
    subagent_name: str,
    request: SubagentPromptUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> SubagentPromptResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    definitions = _require_subagent_definitions(domain)
    matching = next((s for s in definitions if s.name == subagent_name), None)
    if matching is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"domain {domain!r} has no subagent named {subagent_name!r}",
        )

    result = await session.execute(
        select(SubagentPromptOverride).where(
            SubagentPromptOverride.domain == domain,
            SubagentPromptOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    before_prompt = override.system_prompt if override is not None else None
    if override is None:
        override = SubagentPromptOverride(
            domain=domain, subagent_name=subagent_name, system_prompt=request.system_prompt
        )
        session.add(override)
    else:
        override.system_prompt = request.system_prompt
    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_prompt",
        resource_id=subagent_name,
        action="update",
        before={"system_prompt": before_prompt} if before_prompt is not None else None,
        after={"system_prompt": request.system_prompt},
        user_id=user.id,
    )
    await session.commit()

    return SubagentPromptResponse(
        name=matching.name,
        description=matching.description,
        default_system_prompt=matching.system_prompt,
        override_system_prompt=request.system_prompt,
    )


@router.delete(
    "/subagent-prompts/{subagent_name}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a subagent's prompt override, reverting to its config-authored default",
)
async def delete_subagent_prompt_override(
    domain: str, subagent_name: str, user: CurrentUser, session: SessionDep
) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(SubagentPromptOverride).where(
            SubagentPromptOverride.domain == domain,
            SubagentPromptOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    if override is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="no override set")
    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_prompt",
        resource_id=subagent_name,
        action="delete",
        before={"system_prompt": override.system_prompt},
        user_id=user.id,
    )
    await session.delete(override)
    await session.commit()


@router.get(
    "/subagent-enabled", summary="List a domain's subagents with their enabled/disabled state"
)
async def list_subagent_enabled(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[SubagentEnabledResponse]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    definitions = _require_subagent_definitions(domain)
    result = await session.execute(
        select(SubagentEnabledOverride).where(SubagentEnabledOverride.domain == domain)
    )
    overrides = {row.subagent_name: row.enabled for row in result.scalars().all()}
    return [
        SubagentEnabledResponse(name=s.name, enabled=overrides.get(s.name, True))
        for s in definitions
    ]


@router.put(
    "/subagent-enabled/{subagent_name}",
    summary="Enable or disable a subagent — excludes it from the live agent roster when off, keeping its saved prompt/connector overrides intact",
)
async def update_subagent_enabled(
    domain: str,
    subagent_name: str,
    request: SubagentEnabledUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> SubagentEnabledResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    definitions = _require_subagent_definitions(domain)
    matching = next((s for s in definitions if s.name == subagent_name), None)
    if matching is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"domain {domain!r} has no subagent named {subagent_name!r}",
        )

    result = await session.execute(
        select(SubagentEnabledOverride).where(
            SubagentEnabledOverride.domain == domain,
            SubagentEnabledOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    before_enabled = override.enabled if override is not None else None
    if override is None:
        override = SubagentEnabledOverride(
            domain=domain, subagent_name=subagent_name, enabled=request.enabled
        )
        session.add(override)
    else:
        override.enabled = request.enabled
    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_enabled",
        resource_id=subagent_name,
        action="update",
        before={"enabled": before_enabled} if before_enabled is not None else None,
        after={"enabled": request.enabled},
        user_id=user.id,
    )
    await session.commit()

    return SubagentEnabledResponse(name=subagent_name, enabled=request.enabled)


@router.delete(
    "/subagent-enabled/{subagent_name}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a subagent's enabled override, reverting to enabled (the default)",
)
async def delete_subagent_enabled_override(
    domain: str, subagent_name: str, user: CurrentUser, session: SessionDep
) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(SubagentEnabledOverride).where(
            SubagentEnabledOverride.domain == domain,
            SubagentEnabledOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    if override is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="no override set")
    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_enabled",
        resource_id=subagent_name,
        action="delete",
        before={"enabled": override.enabled},
        user_id=user.id,
    )
    await session.delete(override)
    await session.commit()


async def _subagent_connector_responses(
    domain: str, session: SessionDep
) -> list[SubagentConnectorResponse]:
    """Shared by /subagent-connectors GET and PUT so the default+override
    merge logic lives in exactly one place (mirrors
    _subagent_prompt_responses above)."""
    definitions = _require_subagent_definitions(domain)
    result = await session.execute(
        select(SubagentConnectorOverride).where(SubagentConnectorOverride.domain == domain)
    )
    overrides = {row.subagent_name: row for row in result.scalars().all()}
    return [
        SubagentConnectorResponse(
            name=s.name,
            description=s.description,
            default_connector_ref=(
                SubagentConnectorRefOut(
                    catalog_entry_id=s.connector_ref.catalog_entry_id,
                    connection_id=s.connector_ref.connection_id,
                )
                if s.connector_ref is not None
                else None
            ),
            override_connector_ref=(
                SubagentConnectorRefOut(
                    catalog_entry_id=overrides[s.name].catalog_entry_id,
                    connection_id=overrides[s.name].connection_id,
                )
                if s.name in overrides
                else None
            ),
        )
        for s in definitions
    ]


@router.get(
    "/subagent-connectors",
    summary="List a domain's subagents with their default + override connector bindings",
)
async def list_subagent_connectors(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[SubagentConnectorResponse]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    return await _subagent_connector_responses(domain, session)


@router.put(
    "/subagent-connectors/{subagent_name}",
    summary="Set (or replace) a subagent's connector-binding override",
)
async def update_subagent_connector(
    domain: str,
    subagent_name: str,
    request: SubagentConnectorUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> SubagentConnectorResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)
    definitions = _require_subagent_definitions(domain)
    matching = next((s for s in definitions if s.name == subagent_name), None)
    if matching is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"domain {domain!r} has no subagent named {subagent_name!r}",
        )

    # Resolve to a concrete, domain-owned row before storage — the same
    # "no lazy reference" principle SubagentConnectorRef itself enforces.
    conn = await session.get(DomainCatalogConnection, request.connection_id)
    if conn is None or conn.domain != domain:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no connection {request.connection_id!r} for domain {domain!r}",
        )
    if conn.catalog_entry_id != request.catalog_entry_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"connection {request.connection_id!r} belongs to catalog entry "
                f"{conn.catalog_entry_id!r}, not {request.catalog_entry_id!r}"
            ),
        )

    result = await session.execute(
        select(SubagentConnectorOverride).where(
            SubagentConnectorOverride.domain == domain,
            SubagentConnectorOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    before = (
        {"catalog_entry_id": override.catalog_entry_id, "connection_id": override.connection_id}
        if override is not None
        else None
    )
    if override is None:
        override = SubagentConnectorOverride(
            domain=domain,
            subagent_name=subagent_name,
            catalog_entry_id=request.catalog_entry_id,
            connection_id=request.connection_id,
        )
        session.add(override)
    else:
        override.catalog_entry_id = request.catalog_entry_id
        override.connection_id = request.connection_id

    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_connector",
        resource_id=subagent_name,
        action="update",
        before=before,
        after={
            "catalog_entry_id": request.catalog_entry_id,
            "connection_id": request.connection_id,
        },
        user_id=user.id,
    )
    await session.commit()

    return SubagentConnectorResponse(
        name=matching.name,
        description=matching.description,
        default_connector_ref=(
            SubagentConnectorRefOut(
                catalog_entry_id=matching.connector_ref.catalog_entry_id,
                connection_id=matching.connector_ref.connection_id,
            )
            if matching.connector_ref is not None
            else None
        ),
        override_connector_ref=SubagentConnectorRefOut(
            catalog_entry_id=request.catalog_entry_id, connection_id=request.connection_id
        ),
    )


@router.delete(
    "/subagent-connectors/{subagent_name}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a subagent's connector override, reverting to its config-authored default",
)
async def delete_subagent_connector_override(
    domain: str, subagent_name: str, user: CurrentUser, session: SessionDep
) -> None:
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(SubagentConnectorOverride).where(
            SubagentConnectorOverride.domain == domain,
            SubagentConnectorOverride.subagent_name == subagent_name,
        )
    )
    override = result.scalar_one_or_none()
    if override is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="no override set")
    await record_config_audit(
        session,
        domain=domain,
        resource_type="subagent_connector",
        resource_id=subagent_name,
        action="delete",
        before={
            "catalog_entry_id": override.catalog_entry_id,
            "connection_id": override.connection_id,
        },
        user_id=user.id,
    )
    await session.delete(override)
    await session.commit()


@router.put("/guardrails", summary="Update a domain's guardrail limits & PII mask thresholds")
async def update_domain_guardrails(
    domain: str,
    request: GuardrailUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> GuardrailSummary:
    _require_known_domain(domain)
    _require_scope(domain, user)

    result = await session.execute(
        select(DomainGuardrailOverride).where(DomainGuardrailOverride.domain == domain)
    )
    override = result.scalar_one_or_none()

    is_new = override is None
    before: GuardrailSummary | None = None
    if override is not None:
        before = GuardrailSummary(
            tool_call_run_limit=override.tool_call_run_limit,
            tool_call_thread_limit=override.tool_call_thread_limit,
            model_call_run_limit=override.model_call_run_limit,
            model_call_thread_limit=override.model_call_thread_limit,
            pii_types=[p.strip() for p in override.pii_types.split(",") if p.strip()],
        )

    pii_str = ",".join(request.pii_types)
    if override is None:
        override = DomainGuardrailOverride(
            domain=domain,
            tool_call_run_limit=request.tool_call_run_limit,
            tool_call_thread_limit=request.tool_call_thread_limit,
            model_call_run_limit=request.model_call_run_limit,
            model_call_thread_limit=request.model_call_thread_limit,
            pii_types=pii_str,
        )
        session.add(override)
    else:
        override.tool_call_run_limit = request.tool_call_run_limit
        override.tool_call_thread_limit = request.tool_call_thread_limit
        override.model_call_run_limit = request.model_call_run_limit
        override.model_call_thread_limit = request.model_call_thread_limit
        override.pii_types = pii_str

    await record_config_audit(
        session,
        domain=domain,
        resource_type="guardrails",
        action="create" if is_new else "update",
        before=before,
        after=request,
        user_id=user.id,
    )
    await session.commit()

    return GuardrailSummary(
        tool_call_run_limit=override.tool_call_run_limit,
        tool_call_thread_limit=override.tool_call_thread_limit,
        model_call_run_limit=override.model_call_run_limit,
        model_call_thread_limit=override.model_call_thread_limit,
        pii_types=request.pii_types,
    )


@router.put(
    "/llm-config",
    summary="Update a domain's LLM provider, model selection, temperature, and global system prompt guidance",
)
async def update_domain_llm_config(
    domain: str,
    request: LLMConfigUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> LLMConfigSummary:
    _require_known_domain(domain)
    _require_scope(domain, user)

    try:
        provider, model = validate_llm_selection(
            request.model_provider,
            request.model_name,
            custom_model=bool(request.custom_model),
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    result = await session.execute(
        select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == domain)
    )
    override = result.scalar_one_or_none()

    is_new = override is None
    before: LLMConfigSummary | None = None
    if override is not None:
        before = LLMConfigSummary(
            model_provider=override.model_provider,
            model_name=override.model_name,
            temperature=override.temperature,
            global_system_prompt=override.global_system_prompt,
        )

    if override is None:
        override = DomainLLMConfigOverride(
            domain=domain,
            model_provider=provider,
            model_name=model,
            temperature=request.temperature,
            global_system_prompt=request.global_system_prompt,
        )
        session.add(override)
    else:
        override.model_provider = provider
        override.model_name = model
        override.temperature = request.temperature
        override.global_system_prompt = request.global_system_prompt

    after = LLMConfigSummary(
        model_provider=provider,
        model_name=model,
        temperature=request.temperature,
        global_system_prompt=request.global_system_prompt,
    )
    await record_config_audit(
        session,
        domain=domain,
        resource_type="llm_config",
        action="create" if is_new else "update",
        before=before,
        after=after,
        user_id=user.id,
    )
    await session.commit()

    return after


@router.get(
    "/detail",
    summary="Everything one consolidated per-domain page needs: guardrails, "
    "connector, subagents, and skill/rule counts",
)
async def get_domain_detail(
    domain: str, user: CurrentUser, session: SessionDep
) -> DomainDetailResponse:
    _require_known_domain(domain)
    _require_scope(domain, user)

    plugin = domain_registry.resolve(domain)
    config = plugin.config()

    connector_name = next(iter(plugin.connectors()), None)
    if connector_name is None:
        cat_conn_result = await session.execute(
            select(DomainCatalogConnection)
            .where(DomainCatalogConnection.domain == domain)
            .where(DomainCatalogConnection.enabled.is_(True))
            .limit(1)
        )
        cat_conn = cat_conn_result.scalar_one_or_none()
        if cat_conn is not None:
            connector_name = cat_conn.connection_name or cat_conn.catalog_entry_id

    connector_summary: ConnectorSummary | None = None
    if connector_name is not None:
        try:
            client = connector_registry.resolve(connector_name)
            connector_summary = ConnectorSummary(
                name=connector_name,
                url=client.settings.URL,
                auth_type=str(client.settings.AUTH_TYPE),
            )
        except KeyError:
            connector_summary = ConnectorSummary(
                name=connector_name,
                url="",
                auth_type="dynamic",
            )

    common_overlay = (
        await session.execute(
            select(DomainCommonAgentConfig).where(DomainCommonAgentConfig.domain == domain)
        )
    ).scalar_one_or_none()
    common_enabled = _resolve_common_agent_enabled(domain, overlay=common_overlay)

    subagents = (
        await _subagent_prompt_responses(domain, session)
        if getattr(plugin, "subagent_definitions", None) is not None
        else []
    )
    if not common_enabled:
        subagents = [s for s in subagents if s.name != COMMON_AGENT_NAME]

    skills_result = await session.execute(select(DomainSkill).where(DomainSkill.domain == domain))
    skills = list(skills_result.scalars().all())
    rules_result = await session.execute(select(DomainRule).where(DomainRule.domain == domain))
    rules = list(rules_result.scalars().all())

    guardrail_override_result = await session.execute(
        select(DomainGuardrailOverride).where(DomainGuardrailOverride.domain == domain)
    )
    guardrail_override = guardrail_override_result.scalar_one_or_none()

    if guardrail_override is not None:
        pii_types_list = [p.strip() for p in guardrail_override.pii_types.split(",") if p.strip()]
        guardrail_summary = GuardrailSummary(
            tool_call_run_limit=guardrail_override.tool_call_run_limit,
            tool_call_thread_limit=guardrail_override.tool_call_thread_limit,
            model_call_run_limit=guardrail_override.model_call_run_limit,
            model_call_thread_limit=guardrail_override.model_call_thread_limit,
            pii_types=pii_types_list,
        )
    else:
        guardrail_summary = GuardrailSummary(
            tool_call_run_limit=config.guardrails.tool_call_run_limit,
            tool_call_thread_limit=config.guardrails.tool_call_thread_limit,
            model_call_run_limit=config.guardrails.model_call_run_limit,
            model_call_thread_limit=config.guardrails.model_call_thread_limit,
            pii_types=list(config.guardrails.pii_types),
        )

    llm_override_result = await session.execute(
        select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == domain)
    )
    llm_override = llm_override_result.scalar_one_or_none()

    default_provider, default_model = harness_defaults()
    llm_summary = (
        LLMConfigSummary(
            model_provider=llm_override.model_provider,
            model_name=llm_override.model_name,
            temperature=llm_override.temperature,
            global_system_prompt=llm_override.global_system_prompt,
        )
        if llm_override is not None
        else LLMConfigSummary(
            model_provider=default_provider,
            model_name=default_model,
            temperature=0.7,
            global_system_prompt=(
                f"You are the virtual concierge and helpful assistant for the '{domain}' domain. "
                "Be warm, attentive, and helpful. Never hallucinate prices, slots, or booking IDs. "
                "Defer medical diagnoses to doctors. If a requested slot is unavailable, proactively offer "
                "the nearest available alternatives in the same response. Always get explicit confirmation before booking."
            ),
        )
    )

    # Inline tools configuration (allowlist + always-on + DB overlays)
    inline_configs_result = await session.execute(
        select(DomainInlineToolConfig).where(DomainInlineToolConfig.domain == domain)
    )
    inline_configs = {c.tool_name: c for c in inline_configs_result.scalars().all()}
    allowlist = _domain_inline_allowlist(domain)

    inline_tool_summaries: list[InlineToolSummary] = []
    for tool_name, tool_obj in BUILTIN_TOOLS.items():
        is_always_on = tool_name in ALWAYS_ON_TOOLS
        cfg_row = inline_configs.get(tool_name)
        enabled = _inline_tool_enabled(tool_name, allowlist=allowlist, cfg_row=cfg_row)
        config_data = cfg_row.config if cfg_row else {}
        inline_tool_summaries.append(
            InlineToolSummary(
                tool_name=tool_name,
                description=tool_obj.description or "",
                always_on=is_always_on,
                enabled=enabled,
                config=config_data,
            )
        )

    return DomainDetailResponse(
        name=domain,
        agent_mode=getattr(plugin, "agent_mode", None)
        or ("react" if not subagents else "multi_agent"),
        prompt_profile=getattr(getattr(plugin, "_definition", None), "prompt_profile", "generic")
        or "generic",
        system_prompt=(getattr(getattr(plugin, "_definition", None), "system_prompt", "") or ""),
        behavioral_memory=config.behavioral_memory,
        guardrails=guardrail_summary,
        llm_config=llm_summary,
        connector=connector_summary,
        subagents=subagents,
        inline_tools=inline_tool_summaries,
        common_agent=CommonAgentSummary(
            name=COMMON_AGENT_NAME,
            enabled=common_enabled,
            description=COMMON_AGENT_DESCRIPTION,
        ),
        skill_count=len(skills),
        enabled_skill_count=sum(1 for s in skills if s.enabled),
        rule_count=len(rules),
        enabled_rule_count=sum(1 for r in rules if r.enabled),
    )


@router.put(
    "/common-agent",
    summary="Enable or disable the platform common-tools-agent for this domain",
)
async def update_domain_common_agent(
    domain: str,
    request: CommonAgentUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> CommonAgentSummary:
    _require_known_domain(domain)
    _require_scope(domain, user)

    existing = (
        await session.execute(
            select(DomainCommonAgentConfig).where(DomainCommonAgentConfig.domain == domain)
        )
    ).scalar_one_or_none()
    before = {"enabled": existing.enabled} if existing is not None else None

    if existing is None:
        existing = DomainCommonAgentConfig(domain=domain, enabled=bool(request.enabled))
        session.add(existing)
        action = "create"
    else:
        existing.enabled = bool(request.enabled)
        action = "update"

    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    if domain_row is not None:
        domain_row.common_agent_enabled = bool(request.enabled)

    # Keep the live DomainDef in sync for this process (YAML + DB).
    try:
        plugin = domain_registry.resolve(domain)
        definition = getattr(plugin, "_definition", None)
        if definition is not None:
            definition.common_agent_enabled = bool(request.enabled)
    except Exception:
        pass

    await record_config_audit(
        session,
        domain=domain,
        resource_type="common_agent",
        resource_id=COMMON_AGENT_NAME,
        action=action,
        before=before,
        after={"enabled": bool(request.enabled)},
        user_id=user.id,
    )
    await session.commit()

    if domain_row is not None:
        await session.refresh(domain_row)
        register_db_domain(domain_row)

    runtime = getattr(http_request.app.state, "agent_runtime", None)
    if runtime is not None:
        runtime.invalidate_domain(domain)

    return CommonAgentSummary(
        name=COMMON_AGENT_NAME,
        enabled=bool(request.enabled),
        description=COMMON_AGENT_DESCRIPTION,
    )


@router.get("/tools", summary="List inline tools configuration for a domain")
async def list_domain_inline_tools(
    domain: str, user: CurrentUser, session: SessionDep
) -> list[InlineToolSummary]:
    _require_known_domain(domain)
    _require_scope(domain, user)
    inline_configs_result = await session.execute(
        select(DomainInlineToolConfig).where(DomainInlineToolConfig.domain == domain)
    )
    inline_configs = {c.tool_name: c for c in inline_configs_result.scalars().all()}
    allowlist = _domain_inline_allowlist(domain)

    summaries: list[InlineToolSummary] = []
    for tool_name, tool_obj in BUILTIN_TOOLS.items():
        is_always_on = tool_name in ALWAYS_ON_TOOLS
        cfg_row = inline_configs.get(tool_name)
        enabled = _inline_tool_enabled(tool_name, allowlist=allowlist, cfg_row=cfg_row)
        config_data = cfg_row.config if cfg_row else {}
        summaries.append(
            InlineToolSummary(
                tool_name=tool_name,
                description=tool_obj.description or "",
                always_on=is_always_on,
                enabled=enabled,
                config=config_data,
            )
        )
    return summaries


def _sync_inline_tool_allowlist(
    *,
    domain: str,
    tool_name: str,
    enabled: bool,
    domain_row: Domain | None,
) -> None:
    """Keep DomainDef.inline_tools (allowlist) in sync with Studio toggles.

    Overlay rows alone are not enough: `_inline_tool_enabled` and
    `resolve_inline_tools` both require the tool on the allowlist before an
    opt-in tool can appear as enabled / be bound at runtime. Enabling a tool
    that was never provisioned must therefore add it to the allowlist;
    disabling keeps it listed and relies on DomainInlineToolConfig.enabled.
    """
    if tool_name in ALWAYS_ON_TOOL_NAMES:
        return

    if domain_row is not None:
        current = list(domain_row.inline_tools or [])
        if enabled and tool_name not in current:
            domain_row.inline_tools = [*current, tool_name]
            flag_modified(domain_row, "inline_tools")
        return

    # YAML / registry-only domain: update the live definition for this process.
    try:
        plugin = domain_registry.resolve(domain)
    except Exception:
        return
    definition = getattr(plugin, "_definition", None)
    if definition is None:
        return
    current = list(getattr(definition, "inline_tools", None) or [])
    if enabled and tool_name not in current:
        definition.inline_tools = [*current, tool_name]


@router.put("/tools/{tool_name}", summary="Update configuration for a domain inline tool")
async def update_domain_inline_tool(
    domain: str,
    tool_name: str,
    request: InlineToolConfigUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> InlineToolSummary:
    _require_known_domain(domain)
    _require_scope(domain, user)
    if tool_name not in BUILTIN_TOOLS:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown builtin tool {tool_name!r}",
        )

    tool_obj = BUILTIN_TOOLS[tool_name]
    is_always_on = tool_name in ALWAYS_ON_TOOLS

    existing_result = await session.execute(
        select(DomainInlineToolConfig).where(
            DomainInlineToolConfig.domain == domain,
            DomainInlineToolConfig.tool_name == tool_name,
        )
    )
    row = existing_result.scalar_one_or_none()

    is_new = row is None
    before: dict[str, object] | None = None
    if row is not None:
        before = {"enabled": row.enabled, "config": row.config}

    resolved_enabled = True if is_always_on else bool(request.enabled)

    if row is None:
        row = DomainInlineToolConfig(
            domain=domain,
            tool_name=tool_name,
            enabled=resolved_enabled,
            config=request.config,
        )
        session.add(row)
    else:
        row.enabled = resolved_enabled
        row.config = request.config

    domain_row = (
        await session.execute(select(Domain).where(Domain.name == domain))
    ).scalar_one_or_none()
    _sync_inline_tool_allowlist(
        domain=domain,
        tool_name=tool_name,
        enabled=resolved_enabled,
        domain_row=domain_row,
    )

    await record_config_audit(
        session,
        domain=domain,
        resource_type="inline_tool",
        resource_id=tool_name,
        action="create" if is_new else "update",
        before=before,
        after={"enabled": resolved_enabled, "config": request.config},
        user_id=user.id,
    )
    await session.commit()
    await session.refresh(row)

    if domain_row is not None:
        await session.refresh(domain_row)
        register_db_domain(domain_row)

    runtime = getattr(http_request.app.state, "agent_runtime", None)
    if runtime is not None:
        runtime.invalidate_domain(domain)

    allowlist = _domain_inline_allowlist(domain)
    return InlineToolSummary(
        tool_name=tool_name,
        description=tool_obj.description or "",
        always_on=is_always_on,
        enabled=_inline_tool_enabled(tool_name, allowlist=allowlist, cfg_row=row),
        config=row.config,
    )


@router.get(
    "/config-history",
    summary="Read-only audit trail of every config change made to this domain",
)
async def get_domain_config_history(
    domain: str, user: CurrentUser, session: SessionDep, limit: int = 100
) -> list[DomainConfigAuditEntry]:
    """Answers "how do we roll back a bad domain edit without a DB restore":
    read the entry just before the bad one and re-apply its `before` value
    through the normal update route. Newest first."""
    _require_known_domain(domain)
    _require_scope(domain, user)
    result = await session.execute(
        select(DomainConfigAudit)
        .where(DomainConfigAudit.domain == domain)
        .order_by(DomainConfigAudit.created_at.desc())
        .limit(min(limit, 500))
    )
    return [
        DomainConfigAuditEntry(
            id=row.id,
            domain=row.domain,
            resource_type=row.resource_type,
            resource_id=row.resource_id,
            action=row.action,
            before=row.before,
            after=row.after,
            user_id=row.user_id,
            created_at=row.created_at,
        )
        for row in result.scalars().all()
    ]
