"""Super-admin domain provisioning: create a brand-new agent domain (name,
connector, subagents with real tool selections, guardrails) through the API
instead of hand-authoring config/domains/*.yaml. Registered into the live
DomainRegistry immediately on creation — no restart needed (see
domains/loader.py's register_db_domain, called both here and at startup for
every existing row).
"""

from __future__ import annotations

import os

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import delete, select, update

from src.api.deps import (
    CurrentUser,
    SessionDep,
    require_super_admin,
)
from src.api.routes._agent_cache import invalidate_agent_cache
from src.connectors.loader import catalog_connection_registry_name
from src.connectors.registry import UnknownConnectorError, connector_registry
from src.core.crypto import encrypt_credential
from src.domains.common_agent import default_inline_tools_for_new_domain
from src.domains.loader import register_db_domain
from src.domains.registry import domain_registry
from src.domains.seed_data import SEED_DOMAINS
from src.domains.template_seed_data import SEED_TEMPLATES
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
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
from src.models.domain_template import DomainTemplate
from src.models.plugin import PluginDefinition
from src.plugins.loader import register_db_plugin
from src.plugins.registry import plugin_registry
from src.schemas.domain_admin import (
    BuiltinToolCatalogItem,
    DomainConnectorUpdateRequest,
    DomainCreateRequest,
    DomainDeleteRequest,
    DomainDeleteResponse,
    DomainDetailResponse,
    DomainSummaryResponse,
    GuardrailsCreate,
    McpToolBindingCreate,
    SubagentCreate,
)
from src.schemas.domain_template import SaveAsTemplateRequest, TemplateAdminResponse
from src.schemas.seed import SeedRequest, SeedResponse, SeedResultItem
from src.tools.builtins import ALWAYS_ON_TOOLS, BUILTIN_TOOL_UI, BUILTIN_TOOLS
from src.tools.registry import BUILTIN_CONNECTOR_NAME

router = APIRouter(prefix="/domain-admin", tags=["domain-admin"])


def _summary(row: Domain) -> DomainSummaryResponse:
    return DomainSummaryResponse(
        id=row.id,
        name=row.name,
        connector=row.connector,
        agent_mode=getattr(row, "agent_mode", "multi_agent") or "multi_agent",
        inline_tools=list(getattr(row, "inline_tools", []) or []),
        tools=list(getattr(row, "tools", []) or []),
        mcp_tool_bindings=[
            McpToolBindingCreate.model_validate(binding)
            for binding in (getattr(row, "mcp_tool_bindings", []) or [])
        ],
        plugin=getattr(row, "plugin", None),
        subagent_count=len(row.subagents or []),
        behavioral_memory=row.behavioral_memory,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _detail(row: Domain) -> DomainDetailResponse:
    return DomainDetailResponse(
        id=row.id,
        name=row.name,
        connector=row.connector,
        agent_mode=getattr(row, "agent_mode", "multi_agent") or "multi_agent",
        prompt_profile=getattr(row, "prompt_profile", "generic") or "generic",
        system_prompt=getattr(row, "system_prompt", "") or "",
        inline_tools=list(getattr(row, "inline_tools", []) or []),
        tools=list(getattr(row, "tools", []) or []),
        mcp_tool_bindings=[
            McpToolBindingCreate.model_validate(binding)
            for binding in (getattr(row, "mcp_tool_bindings", []) or [])
        ],
        plugin=getattr(row, "plugin", None),
        subagents=[SubagentCreate.model_validate(s) for s in (row.subagents or [])],
        guardrails=GuardrailsCreate.model_validate(row.guardrails or {}),
        behavioral_memory=row.behavioral_memory,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@router.post(
    "/domains",
    summary="Create a new agent domain",
    dependencies=[Depends(require_super_admin)],
)
async def create_domain(
    request: DomainCreateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> DomainDetailResponse:
    # A DB domain's name must not collide with any domain already live in
    # the registry — that set already reflects both YAML-loaded domains and
    # every previously-created DB domain (both are registered at startup/on
    # creation into the same DomainRegistry), so this one check covers both
    # sources without needing to query two places.
    if request.name in domain_registry.names():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a domain named {request.name!r} already exists",
        )

    connector = request.connector
    if connector and connector != BUILTIN_CONNECTOR_NAME:
        try:
            connector_registry.resolve(connector)
        except UnknownConnectorError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    elif connector == BUILTIN_CONNECTOR_NAME:
        connector = BUILTIN_CONNECTOR_NAME

    # A wrapper supplies both the connector and the standard-name vocabulary,
    # so an unknown one would silently degrade the domain to raw backend names
    # — better a 400 here than a domain whose tools quietly stop resolving.
    #
    # Checked against the DATABASE, not just this process's registry: a plugin
    # created by another worker (--workers 4) or an earlier process is real and
    # usable, but absent from the local registry until a restart. Rejecting it
    # would fail domain creation for a plugin the admin can see listed.
    if request.plugin and request.plugin not in plugin_registry.names():
        plugin_row = (
            await session.execute(
                select(PluginDefinition).where(PluginDefinition.name == request.plugin)
            )
        ).scalar_one_or_none()
        if plugin_row is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"unknown plugin {request.plugin!r}",
            )
        register_db_plugin(plugin_row)

    unknown_tools = [t for t in request.inline_tools if t not in BUILTIN_TOOLS]
    if unknown_tools:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unknown inline tool(s): {unknown_tools}",
        )

    seeded_inline = default_inline_tools_for_new_domain(list(request.inline_tools))

    row = Domain(
        name=request.name,
        connector=connector,
        agent_mode=request.agent_mode,
        prompt_profile=request.prompt_profile,
        system_prompt=request.system_prompt,
        inline_tools=seeded_inline,
        common_agent_enabled=True,
        tools=list(request.tools),
        mcp_tool_bindings=[binding.model_dump() for binding in request.mcp_tool_bindings],
        plugin=request.plugin,
        subagents=[s.model_dump() for s in request.subagents],
        skills=[],
        guardrails=request.guardrails.model_dump(),
        behavioral_memory=request.behavioral_memory,
        created_by_user_id=user.id,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)

    # Register immediately so the domain is usable in this same process
    # right away — not just on the next restart.
    register_db_domain(row)
    invalidate_agent_cache(http_request, row.name)

    return _detail(row)


@router.get(
    "/builtin-tools",
    summary="List builtin inline tools available for domain provisioning",
    dependencies=[Depends(require_super_admin)],
)
async def list_builtin_tools(_user: CurrentUser) -> list[BuiltinToolCatalogItem]:
    items: list[BuiltinToolCatalogItem] = []
    for name, tool in BUILTIN_TOOLS.items():
        ui = BUILTIN_TOOL_UI.get(name, {})
        items.append(
            BuiltinToolCatalogItem(
                name=name,
                label=ui.get("label") or name.replace("_", " ").title(),
                description=ui.get("summary") or (tool.description or ""),
                always_on=name in ALWAYS_ON_TOOLS,
            )
        )
    return items


@router.get("/domains", summary="List DB-created domains")
async def list_domains(user: CurrentUser, session: SessionDep) -> list[DomainSummaryResponse]:
    result = await session.execute(select(Domain).order_by(Domain.name))
    rows = result.scalars().all()
    if not user.can_administer_all():
        rows = [row for row in rows if user.can_administer(row.name)]
    return [_summary(row) for row in rows]


@router.get("/domains/{domain_id}", summary="Get one DB-created domain's full definition")
async def get_domain(
    domain_id: str, user: CurrentUser, session: SessionDep
) -> DomainDetailResponse:
    row = await session.get(Domain, domain_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="domain not found")
    if not user.can_administer(row.name):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="not authorized for this domain"
        )
    return _detail(row)


@router.delete(
    "/domains/{domain_id}",
    summary="Permanently delete a DB-created domain and all domain-scoped data",
    dependencies=[Depends(require_super_admin)],
)
async def delete_domain(
    domain_id: str,
    body: DomainDeleteRequest,
    session: SessionDep,
    http_request: Request,
) -> DomainDeleteResponse:
    row = await session.get(Domain, domain_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="domain not found")
    if body.confirmation != row.name:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="type the exact domain name to confirm deletion",
        )

    domain = row.name
    connection_rows = (
        (
            await session.execute(
                select(DomainCatalogConnection).where(DomainCatalogConnection.domain == domain)
            )
        )
        .scalars()
        .all()
    )
    session_ids = select(ChatSession.id).where(ChatSession.domain == domain)
    for model in (
        DomainSkill,
        DomainRule,
        SubagentPromptOverride,
        SubagentConnectorOverride,
        SubagentEnabledOverride,
        DomainGuardrailOverride,
        DomainLLMConfigOverride,
        DomainInlineToolConfig,
        DomainCommonAgentConfig,
        DomainConfigAudit,
        DomainCatalogConnection,
    ):
        await session.execute(delete(model).where(model.domain == domain))
    await session.execute(delete(ChatMessage).where(ChatMessage.session_id.in_(session_ids)))
    await session.execute(delete(ChatSession).where(ChatSession.domain == domain))
    await session.execute(
        update(DomainTemplate)
        .where(DomainTemplate.source_domain_id == row.id)
        .values(source_domain_id=None)
    )
    await session.delete(row)
    await session.commit()

    for connection in connection_rows:
        connector_registry.unregister(
            catalog_connection_registry_name(domain, connection.catalog_entry_id, connection.id)
        )
    domain_registry.unregister(domain)
    invalidate_agent_cache(http_request, domain, deleted=True)
    return DomainDeleteResponse(deleted_domain=domain)


@router.put(
    "/domains/by-name/{domain}/connector",
    summary="Point a domain at a connector (managed connector name or catalog registry name)",
)
async def set_domain_connector(
    domain: str,
    body: DomainConnectorUpdateRequest,
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
) -> DomainDetailResponse:
    """Repoints DomainDef.connector after creation.

    Exists for one specific gap: a subagent with no connector_ref of its own
    resolves its tools against the DOMAIN's connector — so a wizard-created
    domain whose primary attached server is a fresh catalog connection (no
    connector value exists until that connection is created, which happens
    AFTER `POST /domains` returns) needs this second call to actually bind
    them together. Skipping it leaves every subagent resolving against no
    client at all: not a wrong-tool problem, a zero-tools problem — the agent
    has nothing to call and says so.
    """
    result = await session.execute(select(Domain).where(Domain.name == domain))
    row = result.scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="domain not found")
    if not user.can_administer(row.name):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="not authorized for this domain"
        )

    connector = body.connector
    if connector and connector != BUILTIN_CONNECTOR_NAME:
        try:
            connector_registry.resolve(connector)
        except UnknownConnectorError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    row.connector = connector
    await session.commit()
    await session.refresh(row)

    invalidate_agent_cache(http_request, row.name)

    return _detail(row)


@router.post(
    "/seed",
    summary="Seed 10 demo domains (with sample skills/rules) for exploring the harness",
    dependencies=[Depends(require_super_admin)],
)
async def seed_domains(
    user: CurrentUser,
    session: SessionDep,
    http_request: Request,
    body: SeedRequest | None = None,
) -> SeedResponse:
    """Idempotent: a domain already registered (by name, from any source) is
    skipped, not recreated — safe to click again after adding a domain by
    hand. Uses the exact same create paths a human would (Domain row +
    register_db_domain, DomainSkill/DomainRule rows), so seeded domains are
    fully real and editable afterward, not special-cased demo data."""
    req_domains = body.domains if body else None
    include_skills = body.include_skills if body else True
    include_rules = body.include_rules if body else True

    results: list[SeedResultItem] = []

    for seed in SEED_DOMAINS:
        if req_domains is not None and seed.name not in req_domains:
            continue

        if seed.connector and seed.connector != BUILTIN_CONNECTOR_NAME:
            try:
                connector_registry.resolve(seed.connector)
            except UnknownConnectorError:
                results.append(
                    SeedResultItem(name=seed.name, created=False, skills_created=0, rules_created=0)
                )
                continue

        domain_result = await session.execute(select(Domain).where(Domain.name == seed.name))
        row = domain_result.scalar_one_or_none()
        is_new = row is None

        subagents_data = [
            {
                "name": s.name,
                "description": s.description,
                "system_prompt": s.system_prompt,
                "tools": s.tools,
                "interrupt_on": s.interrupt_on,
                "procedural_memory": s.procedural_memory,
            }
            for s in seed.subagents
        ]

        if row is None:
            row = Domain(
                name=seed.name,
                connector=seed.connector,
                agent_mode=seed.agent_mode,
                prompt_profile=seed.prompt_profile,
                system_prompt=seed.system_prompt,
                inline_tools=list(seed.inline_tools),
                subagents=subagents_data,
                skills=[],
                guardrails={},
                behavioral_memory=True,
                created_by_user_id=user.id,
            )
            session.add(row)
        else:
            row.connector = seed.connector
            row.agent_mode = seed.agent_mode
            row.prompt_profile = seed.prompt_profile
            row.system_prompt = seed.system_prompt
            row.inline_tools = list(seed.inline_tools)
            row.subagents = subagents_data
            row.behavioral_memory = True

        await session.flush()
        register_db_domain(row)
        invalidate_agent_cache(http_request, row.name)

        skills_created = 0
        if include_skills:
            for skill in seed.skills:
                existing_skill = (
                    await session.execute(
                        select(DomainSkill).where(
                            DomainSkill.domain == seed.name, DomainSkill.name == skill.name
                        )
                    )
                ).scalar_one_or_none()

                if existing_skill is None:
                    session.add(
                        DomainSkill(
                            domain=seed.name,
                            name=skill.name,
                            description=skill.description,
                            instructions=skill.instructions,
                            enabled=True,
                        )
                    )
                else:
                    existing_skill.description = skill.description
                    existing_skill.instructions = skill.instructions
                    existing_skill.enabled = True
                skills_created += 1

        rules_created = 0
        if include_rules:
            for rule in seed.rules:
                existing_rule = (
                    await session.execute(
                        select(DomainRule).where(
                            DomainRule.domain == seed.name, DomainRule.name == rule.name
                        )
                    )
                ).scalar_one_or_none()

                if existing_rule is None:
                    session.add(
                        DomainRule(
                            domain=seed.name,
                            name=rule.name,
                            description=rule.description,
                            condition=rule.condition,
                            action=rule.action,
                            enabled=True,
                        )
                    )
                else:
                    existing_rule.description = rule.description
                    existing_rule.condition = rule.condition
                    existing_rule.action = rule.action
                    existing_rule.enabled = True
                rules_created += 1

            restr_rule = (
                await session.execute(
                    select(DomainRule).where(
                        DomainRule.domain == seed.name, DomainRule.name == "Domain Restriction"
                    )
                )
            ).scalar_one_or_none()

            if restr_rule is None:
                session.add(
                    DomainRule(
                        domain=seed.name,
                        name="Domain Restriction",
                        description="Confinement to the assigned domain only",
                        condition=f"the user asks a question or makes a request not related to '{seed.name}'",
                        action=f"politely refuse to answer and state that you are only authorized to assist with '{seed.name}'-related matters",
                        enabled=True,
                    )
                )
            else:
                restr_rule.condition = (
                    f"the user asks a question or makes a request not related to '{seed.name}'"
                )
                restr_rule.action = f"politely refuse to answer and state that you are only authorized to assist with '{seed.name}'-related matters"
                restr_rule.enabled = True
            rules_created += 1

        existing_llm_override = (
            await session.execute(
                select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == seed.name)
            )
        ).scalar_one_or_none()

        default_guidance = (
            f"You are the virtual concierge and helpful assistant for the '{seed.name}' domain. "
            "Be warm, attentive, and helpful. Never hallucinate prices, slots, or booking IDs. "
            "Defer medical diagnoses to doctors. If a requested slot is unavailable, proactively offer "
            "the nearest available alternatives in the same response. Always get explicit confirmation before booking."
        )

        if existing_llm_override is None:
            session.add(
                DomainLLMConfigOverride(
                    domain=seed.name,
                    model_provider="openai",
                    model_name="gpt-4o",
                    temperature=0.7,
                    global_system_prompt=default_guidance,
                )
            )
        if seed.connector and seed.connector != BUILTIN_CONNECTOR_NAME:
            existing_conn = (
                await session.execute(
                    select(DomainCatalogConnection).where(
                        DomainCatalogConnection.domain == seed.name,
                        DomainCatalogConnection.catalog_entry_id == seed.connector,
                    )
                )
            ).scalar_one_or_none()

            if existing_conn is None:
                mcp_url = os.getenv(
                    "MCP_URL", "https://913cxkusjb.execute-api.ap-east-1.amazonaws.com/mcp"
                )
                mcp_id = os.getenv("MCP_IDENTIFIER", "intelligent-booking-system@drkudos.com")
                mcp_pwd = os.getenv("MCP_PASSWORD", "Bk123456!")
                session.add(
                    DomainCatalogConnection(
                        domain=seed.name,
                        catalog_entry_id=seed.connector,
                        connection_name=f"{seed.connector.replace('-', ' ').title()} Server",
                        auth_type="login_password",
                        status="connected",
                        enabled=True,
                        identifier=mcp_id,
                        password_encrypted=encrypt_credential(mcp_pwd) if mcp_pwd else "",
                        mcp_url=mcp_url,
                        created_by_user_id=user.id,
                    )
                )

        results.append(
            SeedResultItem(
                name=seed.name,
                created=is_new,
                skills_created=skills_created,
                rules_created=rules_created,
            )
        )

    await session.commit()
    return SeedResponse(results=results)


def _template_admin(row: DomainTemplate) -> TemplateAdminResponse:
    return TemplateAdminResponse(
        id=row.id,
        name=row.name,
        display_name=row.display_name,
        display_description=row.display_description,
        category=row.category,
        source_domain_id=row.source_domain_id,
        agent_mode=row.agent_mode,
        connector=row.connector,
        plugin=row.plugin,
        fillable_schema=row.fillable_schema or [],
        safety_toggle_schema=row.safety_toggle_schema or [],
        activation_count=row.activation_count,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@router.post(
    "/domains/{domain_id}/save-as-template",
    summary="Freeze a working domain's technical assembly into a reusable, "
    "Business-Owner-facing template",
    dependencies=[Depends(require_super_admin)],
)
async def save_as_template(
    domain_id: str,
    request: SaveAsTemplateRequest,
    user: CurrentUser,
    session: SessionDep,
) -> TemplateAdminResponse:
    """Platform team's bridge action connecting the internal wizard to the
    Business Owner onboarding flow (see docs/agent-harness-architecture.md
    and the provisioning-redesign plan, §5.2). The template captures the
    source domain's connector/plugin/tools/agent_mode/guardrails verbatim —
    a Business Owner customizes only the fillable_schema fields and
    safety_toggle_schema toggles declared here, never the underlying
    assembly."""
    if domain_id != request.domain_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="domain_id in path and body must match",
        )

    source = await session.get(Domain, domain_id)
    if source is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="domain not found")

    existing = (
        await session.execute(select(DomainTemplate).where(DomainTemplate.name == request.name))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"a template named {request.name!r} already exists",
        )

    fillable_keys = {f.key for f in request.fillable_schema}
    unknown_placeholders = [
        key for key in fillable_keys if f"{{{{{key}}}}}" not in source.system_prompt
    ]
    if unknown_placeholders and source.system_prompt:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "fillable_schema key(s) not found as {{key}} placeholders in "
                f"the source domain's system_prompt: {unknown_placeholders}"
            ),
        )

    row = DomainTemplate(
        name=request.name,
        display_name=request.display_name,
        display_description=request.display_description,
        category=request.category,
        source_domain_id=source.id,
        agent_mode=source.agent_mode,
        prompt_profile=source.prompt_profile,
        system_prompt_template=source.system_prompt,
        connector=source.connector,
        plugin=source.plugin,
        inline_tools=list(source.inline_tools or []),
        tools=list(source.tools or []),
        subagents=list(source.subagents or []),
        base_guardrails=dict(source.guardrails or {}),
        fillable_schema=[f.model_dump() for f in request.fillable_schema],
        safety_toggle_schema=[t.model_dump() for t in request.safety_toggle_schema],
        created_by_user_id=user.id,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)

    return _template_admin(row)


@router.get(
    "/templates",
    summary="List templates (Platform-team view, includes technical assembly)",
    dependencies=[Depends(require_super_admin)],
)
async def list_templates_admin(session: SessionDep) -> list[TemplateAdminResponse]:
    result = await session.execute(select(DomainTemplate).order_by(DomainTemplate.name))
    return [_template_admin(row) for row in result.scalars().all()]


@router.post(
    "/seed-templates",
    summary="Seed a small set of Business-Owner-facing templates for local dev/demo",
    dependencies=[Depends(require_super_admin)],
)
async def seed_templates(user: CurrentUser, session: SessionDep) -> list[TemplateAdminResponse]:
    """Idempotent, same rationale as /seed: safe to call again after adding a
    template by hand — an existing template (by name) is updated in place,
    not duplicated."""
    results: list[DomainTemplate] = []

    for seed in SEED_TEMPLATES:
        row = (
            await session.execute(select(DomainTemplate).where(DomainTemplate.name == seed.name))
        ).scalar_one_or_none()

        fillable = [
            {
                "key": f.key,
                "label": f.label,
                "help_text": f.help_text,
                "kind": f.kind,
                "required": f.required,
            }
            for f in seed.fillable_schema
        ]
        toggles = [
            {
                "key": t.key,
                "label": t.label,
                "default": t.default,
                "guardrail_patch": t.guardrail_patch,
            }
            for t in seed.safety_toggle_schema
        ]

        if row is None:
            row = DomainTemplate(
                name=seed.name,
                display_name=seed.display_name,
                display_description=seed.display_description,
                category=seed.category,
                source_domain_id=None,
                agent_mode=seed.agent_mode,
                prompt_profile=seed.prompt_profile,
                system_prompt_template=seed.system_prompt_template,
                connector=seed.connector,
                plugin=None,
                inline_tools=list(seed.inline_tools),
                tools=[],
                subagents=[],
                base_guardrails=dict(seed.base_guardrails),
                fillable_schema=fillable,
                safety_toggle_schema=toggles,
                created_by_user_id=user.id,
            )
            session.add(row)
        else:
            row.display_name = seed.display_name
            row.display_description = seed.display_description
            row.category = seed.category
            row.agent_mode = seed.agent_mode
            row.prompt_profile = seed.prompt_profile
            row.system_prompt_template = seed.system_prompt_template
            row.connector = seed.connector
            row.inline_tools = list(seed.inline_tools)
            row.base_guardrails = dict(seed.base_guardrails)
            row.fillable_schema = fillable
            row.safety_toggle_schema = toggles

        results.append(row)

    await session.commit()
    for row in results:
        await session.refresh(row)

    return [_template_admin(row) for row in results]
