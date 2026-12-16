"""The Business Owner onboarding flow: pick a template, answer business
questions, toggle plain-language safety switches, activate. Every response
shape here stays in business language — the technical Domain assembly
(connector/plugin/agent_mode/tools) is filled in from the DomainTemplate and
never surfaced to the caller. See owner_onboarding's design in the
provisioning-redesign plan §3 and the schemas in schemas/owner_onboarding.py.

Mirrors domain_admin.py::create_domain's registration/cache-invalidation
steps exactly — a Domain created here is exactly as live and real as one a
Platform-team admin creates through the internal wizard.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any
from uuid import uuid4

import structlog
from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import StreamingResponse  # noqa: TC002 - FastAPI return annotation
from sqlalchemy import select

from src.agents.session_tracking import record_chat_message, record_session_turn
from src.agents.turn import PendingHumanReviewError, build_turn_context
from src.api.chat.service import execute_prepared_chat_turn
from src.api.chat.turn_setup import PreparedChatTurn
from src.api.deps import SessionDep  # noqa: TC001 - FastAPI runtime annotations
from src.api.owner_deps import CurrentBusinessOwner  # noqa: TC001 - FastAPI runtime annotations
from src.domains.behavior_prompt import build_domain_behavior_prompt
from src.domains.common_agent import default_inline_tools_for_new_domain
from src.domains.config_audit import record_config_audit
from src.domains.loader import register_db_domain
from src.domains.prompt_overrides import build_prompt_overrides
from src.domains.registry import UnknownDomainError, domain_registry
from src.models.chat_message import ChatMessage
from src.models.chat_session import ChatSession
from src.models.domain import Domain
from src.models.domain_config import (
    DomainCommonAgentConfig,
    DomainConfigAudit,
    DomainInlineToolConfig,
    DomainLLMConfigOverride,
    DomainRule,
)
from src.models.domain_template import DomainTemplate
from src.schemas.chat import ChatRequest, ChatResponse  # noqa: TC001 - FastAPI runtime annotations
from src.schemas.chat_session import ChatSessionResponse
from src.schemas.domain_template import TemplateCardResponse, TemplateDetailResponse
from src.schemas.owner_onboarding import (
    ActivateAssistantRequest,
    ActivityFeedEntry,
    AssistantSummaryResponse,
    BusinessInfoFieldResponse,
    BusinessInfoResponse,
    BusinessInfoUpdateRequest,
    CapabilityResponse,
    InstructionsResponse,
    InstructionsUpdateRequest,
    MyAssistantResponse,
    OwnerRuleCreateRequest,
    OwnerRuleResponse,
    OwnerRuleUpdateRequest,
    PauseStateResponse,
    SafetyToggleResponse,
    SafetyUpdateRequest,
)
from src.tools.builtins import ALWAYS_ON_TOOLS, BUILTIN_TOOLS
from src.tools.policy import ALWAYS_ON_TOOL_NAMES, ToolRuntimeConfig

router = APIRouter(prefix="/owner", tags=["owner-onboarding"])
log = structlog.get_logger(__name__)

_PLACEHOLDER_RE = re.compile(r"\{\{([a-z0-9_]+)\}\}")


def _invalidate_agent_cache(http_request: Request, domain: str) -> None:
    runtime = getattr(http_request.app.state, "agent_runtime", None)
    if runtime is not None:
        runtime.invalidate_domain(domain)


def _fill_prompt(template_text: str, answers: dict[str, str]) -> str:
    def _sub(match: re.Match[str]) -> str:
        return answers.get(match.group(1), "")

    return _PLACEHOLDER_RE.sub(_sub, template_text)


def _resolved_guardrails(template: DomainTemplate, overrides: dict[str, bool]) -> dict[str, Any]:
    """Start from base_guardrails, merge in each enabled safety toggle's
    guardrail_patch — a toggle a Business Owner never explicitly touched
    uses the template's declared default, not "off"."""
    guardrails = dict(template.base_guardrails or {})
    pii_types = set(guardrails.get("pii_types", []))

    for toggle in template.safety_toggle_schema or []:
        key = toggle["key"]
        enabled = overrides.get(key, toggle.get("default", True))
        if not enabled:
            continue
        patch = toggle.get("guardrail_patch") or {}
        for patch_key, patch_value in patch.items():
            if patch_key == "pii_types":
                pii_types.update(patch_value)
            else:
                guardrails[patch_key] = patch_value

    guardrails["pii_types"] = sorted(pii_types)
    return guardrails


@router.get("/templates", summary="List assistant templates a Business Owner can pick from")
async def list_templates(session: SessionDep) -> list[TemplateCardResponse]:
    result = await session.execute(select(DomainTemplate).order_by(DomainTemplate.display_name))
    return [
        TemplateCardResponse(
            id=row.id,
            name=row.name,
            display_name=row.display_name,
            display_description=row.display_description,
            category=row.category,
        )
        for row in result.scalars().all()
    ]


@router.get("/templates/{template_id}", summary="Fetch one template's business-facing form")
async def get_template(template_id: str, session: SessionDep) -> TemplateDetailResponse:
    row = await session.get(DomainTemplate, template_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="template not found")
    return TemplateDetailResponse(
        id=row.id,
        name=row.name,
        display_name=row.display_name,
        display_description=row.display_description,
        category=row.category,
        fillable_schema=row.fillable_schema or [],
        safety_toggle_schema=row.safety_toggle_schema or [],
    )


@router.post(
    "/templates/{template_id}/preview-summary",
    summary="Plain-English review summary before activating",
)
async def preview_summary(
    template_id: str, request: ActivateAssistantRequest, session: SessionDep
) -> AssistantSummaryResponse:
    template = await session.get(DomainTemplate, template_id)
    if template is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="template not found")

    business_name = request.business_answers.get("business_name", "Your business")
    capabilities = [f"Answers questions about {business_name} using the information you provided."]
    if template.tools or template.subagents:
        capabilities.append(
            f"Can help customers with what {template.display_name.lower()} is designed for."
        )

    boundaries: list[str] = []
    for toggle in template.safety_toggle_schema or []:
        enabled = request.safety_toggle_overrides.get(toggle["key"], toggle.get("default", True))
        if enabled:
            boundaries.append(toggle["label"])

    return AssistantSummaryResponse(
        headline=f"Your assistant will represent {business_name}.",
        capabilities=capabilities,
        boundaries=boundaries,
    )


@router.post("/activate", summary="Turn on a Business Owner's assistant")
async def activate(
    request: ActivateAssistantRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> MyAssistantResponse:
    template = await session.get(DomainTemplate, request.template_id)
    if template is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="template not found")

    if request.assistant_name in domain_registry.names():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"an assistant named {request.assistant_name!r} already exists",
        )

    missing = [
        f["key"]
        for f in (template.fillable_schema or [])
        if f.get("required", True) and not request.business_answers.get(f["key"], "").strip()
    ]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"missing required business info: {missing}",
        )

    system_prompt = _fill_prompt(template.system_prompt_template, request.business_answers)
    guardrails = _resolved_guardrails(template, request.safety_toggle_overrides)

    row = Domain(
        name=request.assistant_name,
        connector=template.connector,
        agent_mode=template.agent_mode,
        prompt_profile=template.prompt_profile,
        system_prompt=system_prompt,
        inline_tools=default_inline_tools_for_new_domain(list(template.inline_tools or [])),
        common_agent_enabled=True,
        tools=list(template.tools or []),
        plugin=template.plugin,
        subagents=list(template.subagents or []),
        skills=[],
        guardrails=guardrails,
        behavioral_memory=True,
        business_answers=dict(request.business_answers),
        template_id=template.id,
        created_by_user_id=account.id,
    )
    session.add(row)
    # Domain.id's default=uuid4 lambda only fires on flush, not at Python
    # construction time — flush now so row.id is real before it's stored
    # onto account.domain_ids below.
    await session.flush()

    template.activation_count += 1
    account.domain_ids = [*account.domain_ids, row.id]

    await session.commit()
    await session.refresh(row)

    register_db_domain(row)
    _invalidate_agent_cache(http_request, row.name)

    return MyAssistantResponse(
        domain_id=row.id,
        assistant_name=row.name,
        is_live=True,
        template_display_name=template.display_name,
        business_answers=request.business_answers,
        safety_toggles=[
            {
                "key": t["key"],
                "label": t["label"],
                "enabled": request.safety_toggle_overrides.get(t["key"], t.get("default", True)),
            }
            for t in (template.safety_toggle_schema or [])
        ],
    )


@router.post("/chat", summary="Chat with your own activated assistant", response_model=None)
async def owner_chat(
    request: ChatRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> ChatResponse | StreamingResponse:
    """Business-Owner-scoped counterpart to routes/chat.py::chat — same turn
    sequence (runtime.get_agent -> build_turn_context -> agent.ainvoke/
    astream_events -> finalize_turn) and the same SSE event contract via the
    shared _stream_turn, deliberately NOT sharing that route's auth
    (CurrentUser/user.can_administer), since a Business Owner is never a User
    row. Authorization here is simply: is this domain one of the account's
    own domain_ids — the same check my_assistant already makes.

    HITL resume is intentionally out of scope for this POC slice's
    Preview/My-Assistant chat — the internal chat.py route (used by Platform
    team's own chat tester) keeps that full surface; this endpoint only
    needs a plain question-in, answer-out turn, streamed or not."""
    domain_row = (
        await session.execute(select(Domain).where(Domain.name == request.domain))
    ).scalar_one_or_none()
    if domain_row is None or domain_row.id not in account.domain_ids:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="not authorized for this assistant",
        )
    if domain_row.paused_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Your assistant is currently turned off. Turn it back on to chat.",
        )

    session_id = request.session_id or str(uuid4())
    request.user_id = account.id
    await record_session_turn(
        session,
        session_id=session_id,
        user_id=account.id,
        domain=request.domain,
        message=request.message,
    )

    user_message_id = str(uuid4())
    if request.message:
        await record_chat_message(
            session,
            session_id=session_id,
            role="user",
            text=request.message,
            message_id=user_message_id,
        )
    elif request.resume_paused:
        await record_chat_message(
            session,
            session_id=session_id,
            role="user",
            text="[Resumed generation after pause]",
        )

    runtime = http_request.app.state.agent_runtime
    extra_prompt = await build_domain_behavior_prompt(session, domain=request.domain)
    prompt_overrides = await build_prompt_overrides(session, domain=request.domain)

    llm_row = (
        await session.execute(
            select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == request.domain)
        )
    ).scalar_one_or_none()
    inline_cfg_result = await session.execute(
        select(DomainInlineToolConfig).where(DomainInlineToolConfig.domain == request.domain)
    )
    inline_tool_overlays = {
        row.tool_name: ToolRuntimeConfig(enabled=row.enabled, config=dict(row.config or {}))
        for row in inline_cfg_result.scalars().all()
    }

    common_cfg = (
        await session.execute(
            select(DomainCommonAgentConfig).where(DomainCommonAgentConfig.domain == request.domain)
        )
    ).scalar_one_or_none()
    try:
        # domain_registry.resolve can raise UnknownDomainError same as
        # get_agent below — both need the same 404 handling, so this has to
        # share that except clause rather than running before the try.
        definition = getattr(domain_registry.resolve(request.domain), "_definition", None)
        common_agent_enabled = (
            bool(common_cfg.enabled)
            if common_cfg is not None
            else bool(getattr(definition, "common_agent_enabled", True))
        )
        agent = await runtime.get_agent(
            request.domain,
            extra_prompt=extra_prompt,
            prompt_overrides=prompt_overrides,
            llm_provider=llm_row.model_provider if llm_row else None,
            llm_model=llm_row.model_name if llm_row else None,
            llm_temperature=float(llm_row.temperature) if llm_row else 0.7,
            inline_tool_overlays=inline_tool_overlays or None,
            common_agent_enabled=common_agent_enabled,
        )
    except UnknownDomainError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    try:
        ctx = await build_turn_context(
            request,
            runtime=runtime,
            agent=agent,
            session_id=session_id,
            user_message_id=user_message_id,
        )
    except PendingHumanReviewError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    return await execute_prepared_chat_turn(
        request,
        PreparedChatTurn(
            agent=agent,
            context=ctx,
            session_id=session_id,
            user_message_id=user_message_id,
            execution_plan=None,
        ),
        runtime=runtime,
        session=session,
    )


@router.post(
    "/chat/{session_id}/pause",
    summary="Pause an in-flight streamed generation for session_id",
)
async def owner_pause_chat(
    session_id: str, http_request: Request, account: CurrentBusinessOwner, session: SessionDep
) -> dict[str, bool]:
    """Business-Owner-scoped counterpart to routes/chat.py::pause_chat — see
    that function's docstring for the mechanics. Not to be confused with
    /owner/assistant/{domain_id}/pause below, which turns the whole
    assistant off; this only cancels one in-flight chat turn."""
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != account.id:
        raise HTTPException(status_code=404, detail=f"no session {session_id!r}")
    runtime = http_request.app.state.agent_runtime
    paused = await runtime.request_pause(session_id)
    return {"paused": paused}


async def _load_owned_domain(
    session: SessionDep, account: CurrentBusinessOwner, domain_id: str
) -> Domain:
    row = await session.get(Domain, domain_id)
    if row is None or row.id not in account.domain_ids:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="assistant not found")
    return row


async def _safety_toggles(session: SessionDep, row: Domain) -> list[dict[str, Any]]:
    if row.template_id is None:
        return []
    template = await session.get(DomainTemplate, row.template_id)
    if template is None:
        return []
    overrides = _guardrails_to_toggle_overrides(template, row.guardrails or {})
    return [
        {
            "key": t["key"],
            "label": t["label"],
            "enabled": overrides.get(t["key"], t.get("default", True)),
        }
        for t in (template.safety_toggle_schema or [])
    ]


def _guardrails_to_toggle_overrides(
    template: DomainTemplate, guardrails: dict[str, Any]
) -> dict[str, bool]:
    """Infer each toggle's current on/off from the domain's resolved
    guardrails — the toggle overrides themselves aren't stored anywhere;
    only their resolved effect (Domain.guardrails) is. A toggle reads as
    enabled when every key/value its guardrail_patch declares is still
    present in the domain's current guardrails."""
    result: dict[str, bool] = {}
    pii_types = set(guardrails.get("pii_types", []))
    for toggle in template.safety_toggle_schema or []:
        patch = toggle.get("guardrail_patch") or {}
        if not patch:
            result[toggle["key"]] = toggle.get("default", True)
            continue
        enabled = True
        for patch_key, patch_value in patch.items():
            if patch_key == "pii_types":
                if not set(patch_value).issubset(pii_types):
                    enabled = False
            elif guardrails.get(patch_key) != patch_value:
                enabled = False
        result[toggle["key"]] = enabled
    return result


@router.get("/my-assistant", summary="The Business Owner's current assistant, if any")
async def my_assistant(
    account: CurrentBusinessOwner, session: SessionDep
) -> MyAssistantResponse | None:
    if not account.domain_ids:
        return None

    row = await session.get(Domain, account.domain_ids[-1])
    if row is None:
        return None

    template = await session.get(DomainTemplate, row.template_id) if row.template_id else None

    return MyAssistantResponse(
        domain_id=row.id,
        assistant_name=row.name,
        is_live=row.paused_at is None,
        template_display_name=template.display_name if template else row.name,
        business_answers=row.business_answers or {},
        safety_toggles=await _safety_toggles(session, row),
    )


# ---------------------------------------------------------------------------
# Customize: "How it talks" — freeform tone/extra instructions
# ---------------------------------------------------------------------------


@router.get("/assistant/{domain_id}/instructions", summary="Get the assistant's extra instructions")
async def get_instructions(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> InstructionsResponse:
    row = await _load_owned_domain(session, account, domain_id)
    llm_row = (
        await session.execute(
            select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == row.name)
        )
    ).scalar_one_or_none()
    return InstructionsResponse(extra_instructions=llm_row.global_system_prompt if llm_row else "")


@router.put(
    "/assistant/{domain_id}/instructions", summary="Update the assistant's extra instructions"
)
async def update_instructions(
    domain_id: str,
    request: InstructionsUpdateRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> InstructionsResponse:
    row = await _load_owned_domain(session, account, domain_id)
    result = await session.execute(
        select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == row.name)
    )
    override = result.scalar_one_or_none()
    before = override.global_system_prompt if override else None

    if override is None:
        override = DomainLLMConfigOverride(
            domain=row.name, global_system_prompt=request.extra_instructions
        )
        session.add(override)
        action = "create"
    else:
        override.global_system_prompt = request.extra_instructions
        action = "update"

    await record_config_audit(
        session,
        domain=row.name,
        resource_type="llm_config",
        action=action,
        before={"global_system_prompt": before} if before is not None else None,
        after={"global_system_prompt": request.extra_instructions},
        user_id=account.id,
    )
    await session.commit()
    _invalidate_agent_cache(http_request, row.name)

    return InstructionsResponse(extra_instructions=request.extra_instructions)


# ---------------------------------------------------------------------------
# Customize: "Your business info" — re-edit the template's fillable answers
# ---------------------------------------------------------------------------


@router.get(
    "/assistant/{domain_id}/business-info", summary="Get the assistant's business-info answers"
)
async def get_business_info(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> BusinessInfoResponse:
    row = await _load_owned_domain(session, account, domain_id)
    template = await session.get(DomainTemplate, row.template_id) if row.template_id else None
    answers = row.business_answers or {}
    if template is None:
        return BusinessInfoResponse(
            fields=[BusinessInfoFieldResponse(key=k, label=k, value=v) for k, v in answers.items()]
        )
    return BusinessInfoResponse(
        fields=[
            BusinessInfoFieldResponse(
                key=f["key"],
                label=f.get("label", f["key"]),
                help_text=f.get("help_text", ""),
                kind=f.get("kind", "text"),
                required=f.get("required", True),
                value=answers.get(f["key"], ""),
            )
            for f in (template.fillable_schema or [])
        ]
    )


@router.put(
    "/assistant/{domain_id}/business-info", summary="Update the assistant's business-info answers"
)
async def update_business_info(
    domain_id: str,
    request: BusinessInfoUpdateRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> BusinessInfoResponse:
    row = await _load_owned_domain(session, account, domain_id)
    template = await session.get(DomainTemplate, row.template_id) if row.template_id else None
    if template is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="this assistant has no linked template to rebuild its prompt from",
        )

    before = dict(row.business_answers or {})
    merged_answers = {**before, **request.business_answers}

    missing = [
        f["key"]
        for f in (template.fillable_schema or [])
        if f.get("required", True) and not merged_answers.get(f["key"], "").strip()
    ]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"missing required business info: {missing}",
        )

    row.business_answers = merged_answers
    row.system_prompt = _fill_prompt(template.system_prompt_template, merged_answers)

    await record_config_audit(
        session,
        domain=row.name,
        resource_type="business_info",
        action="update",
        before=before,
        after=merged_answers,
        user_id=account.id,
    )
    await session.commit()
    _invalidate_agent_cache(http_request, row.name)

    return BusinessInfoResponse(
        fields=[
            BusinessInfoFieldResponse(
                key=f["key"],
                label=f.get("label", f["key"]),
                help_text=f.get("help_text", ""),
                kind=f.get("kind", "text"),
                required=f.get("required", True),
                value=merged_answers.get(f["key"], ""),
            )
            for f in (template.fillable_schema or [])
        ]
    )


# ---------------------------------------------------------------------------
# Customize: "House rules" — plain when/then rules (mirrors admin DomainRule
# CRUD, scoped to the caller's own domain instead of user.can_administer)
# ---------------------------------------------------------------------------


def _owner_rule_response(rule: DomainRule) -> OwnerRuleResponse:
    return OwnerRuleResponse(
        id=rule.id,
        name=rule.name,
        description=rule.description,
        condition=rule.condition,
        action=rule.action,
        enabled=rule.enabled,
    )


@router.get("/assistant/{domain_id}/rules", summary="List the assistant's house rules")
async def list_owner_rules(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> list[OwnerRuleResponse]:
    row = await _load_owned_domain(session, account, domain_id)
    result = await session.execute(
        select(DomainRule).where(DomainRule.domain == row.name).order_by(DomainRule.name)
    )
    return [_owner_rule_response(r) for r in result.scalars().all()]


@router.post("/assistant/{domain_id}/rules", summary="Add a house rule")
async def create_owner_rule(
    domain_id: str,
    request: OwnerRuleCreateRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> OwnerRuleResponse:
    row = await _load_owned_domain(session, account, domain_id)
    rule = DomainRule(domain=row.name, **request.model_dump())
    session.add(rule)
    await session.flush()
    await record_config_audit(
        session,
        domain=row.name,
        resource_type="rule",
        resource_id=rule.id,
        action="create",
        after=request,
        user_id=account.id,
    )
    await session.commit()
    await session.refresh(rule)
    _invalidate_agent_cache(http_request, row.name)
    return _owner_rule_response(rule)


@router.put("/assistant/{domain_id}/rules/{rule_id}", summary="Update a house rule")
async def update_owner_rule(
    domain_id: str,
    rule_id: str,
    request: OwnerRuleUpdateRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> OwnerRuleResponse:
    row = await _load_owned_domain(session, account, domain_id)
    rule = await session.get(DomainRule, rule_id)
    if rule is None or rule.domain != row.name:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="rule not found")

    before = _owner_rule_response(rule)
    for field, value in request.model_dump(exclude_unset=True).items():
        setattr(rule, field, value)
    await record_config_audit(
        session,
        domain=row.name,
        resource_type="rule",
        resource_id=rule.id,
        action="update",
        before=before,
        after=_owner_rule_response(rule),
        user_id=account.id,
    )
    await session.commit()
    await session.refresh(rule)
    _invalidate_agent_cache(http_request, row.name)
    return _owner_rule_response(rule)


@router.delete(
    "/assistant/{domain_id}/rules/{rule_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a house rule",
)
async def delete_owner_rule(
    domain_id: str,
    rule_id: str,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> None:
    row = await _load_owned_domain(session, account, domain_id)
    rule = await session.get(DomainRule, rule_id)
    if rule is None or rule.domain != row.name:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="rule not found")
    await record_config_audit(
        session,
        domain=row.name,
        resource_type="rule",
        resource_id=rule.id,
        action="delete",
        before=_owner_rule_response(rule),
        user_id=account.id,
    )
    await session.delete(rule)
    await session.commit()
    _invalidate_agent_cache(http_request, row.name)


# ---------------------------------------------------------------------------
# Customize: "What it can do" — capability list, restricted to the template's
# own inline-tool allowlist (an owner can never enable a tool their template
# didn't offer, only toggle within that set).
# ---------------------------------------------------------------------------


def _domain_inline_allowlist(domain_name: str) -> list[str]:
    plugin = domain_registry.resolve(domain_name)
    definition = getattr(plugin, "_definition", None)
    if definition is None:
        return []
    return list(getattr(definition, "inline_tools", []) or [])


def _inline_tool_enabled(
    tool_name: str, *, allowlist: list[str], cfg_row: DomainInlineToolConfig | None
) -> bool:
    if tool_name in ALWAYS_ON_TOOL_NAMES:
        return True
    if tool_name not in allowlist:
        return False
    if cfg_row is not None:
        return bool(cfg_row.enabled)
    return True


@router.get("/assistant/{domain_id}/capabilities", summary="List what the assistant can do")
async def list_capabilities(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> list[CapabilityResponse]:
    row = await _load_owned_domain(session, account, domain_id)
    allowlist = _domain_inline_allowlist(row.name)
    if not allowlist:
        return []

    inline_configs_result = await session.execute(
        select(DomainInlineToolConfig).where(DomainInlineToolConfig.domain == row.name)
    )
    inline_configs = {c.tool_name: c for c in inline_configs_result.scalars().all()}

    capabilities: list[CapabilityResponse] = []
    for tool_name in allowlist:
        tool_obj = BUILTIN_TOOLS.get(tool_name)
        if tool_obj is None:
            continue
        cfg_row = inline_configs.get(tool_name)
        capabilities.append(
            CapabilityResponse(
                key=tool_name,
                label=tool_name.replace("_", " ").capitalize(),
                description=tool_obj.description or "",
                always_on=tool_name in ALWAYS_ON_TOOLS,
                enabled=_inline_tool_enabled(tool_name, allowlist=allowlist, cfg_row=cfg_row),
            )
        )
    return capabilities


@router.put(
    "/assistant/{domain_id}/capabilities/{tool_name}",
    summary="Turn a capability on or off",
)
async def update_capability(
    domain_id: str,
    tool_name: str,
    enabled: bool,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> CapabilityResponse:
    row = await _load_owned_domain(session, account, domain_id)
    allowlist = _domain_inline_allowlist(row.name)
    is_always_on = tool_name in ALWAYS_ON_TOOLS
    if tool_name not in BUILTIN_TOOLS or (tool_name not in allowlist and not is_always_on):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="unknown capability")

    result = await session.execute(
        select(DomainInlineToolConfig).where(
            DomainInlineToolConfig.domain == row.name, DomainInlineToolConfig.tool_name == tool_name
        )
    )
    cfg_row = result.scalar_one_or_none()
    before = {"enabled": cfg_row.enabled} if cfg_row else None
    resolved_enabled = enabled if not is_always_on else True

    if cfg_row is None:
        cfg_row = DomainInlineToolConfig(
            domain=row.name, tool_name=tool_name, enabled=resolved_enabled
        )
        session.add(cfg_row)
        audit_action = "create"
    else:
        cfg_row.enabled = resolved_enabled
        audit_action = "update"

    await record_config_audit(
        session,
        domain=row.name,
        resource_type="inline_tool",
        resource_id=tool_name,
        action=audit_action,
        before=before,
        after={"enabled": resolved_enabled},
        user_id=account.id,
    )
    await session.commit()
    await session.refresh(cfg_row)
    _invalidate_agent_cache(http_request, row.name)

    tool_obj = BUILTIN_TOOLS[tool_name]
    return CapabilityResponse(
        key=tool_name,
        label=tool_name.replace("_", " ").capitalize(),
        description=tool_obj.description or "",
        always_on=is_always_on,
        enabled=cfg_row.enabled,
    )


# ---------------------------------------------------------------------------
# Customize: "Safety" — the template's safety toggles, editable post-activation
# ---------------------------------------------------------------------------


@router.get("/assistant/{domain_id}/safety", summary="Get the assistant's safety toggles")
async def get_safety(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> list[SafetyToggleResponse]:
    row = await _load_owned_domain(session, account, domain_id)
    return [SafetyToggleResponse(**t) for t in await _safety_toggles(session, row)]


@router.put("/assistant/{domain_id}/safety", summary="Update the assistant's safety toggles")
async def update_safety(
    domain_id: str,
    request: SafetyUpdateRequest,
    account: CurrentBusinessOwner,
    session: SessionDep,
    http_request: Request,
) -> list[SafetyToggleResponse]:
    row = await _load_owned_domain(session, account, domain_id)
    template = await session.get(DomainTemplate, row.template_id) if row.template_id else None
    if template is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="this assistant has no linked template to resolve safety toggles from",
        )

    before = dict(row.guardrails or {})
    current_overrides = _guardrails_to_toggle_overrides(template, before)
    merged_overrides = {**current_overrides, **request.safety_toggle_overrides}
    row.guardrails = _resolved_guardrails(template, merged_overrides)

    await record_config_audit(
        session,
        domain=row.name,
        resource_type="guardrails",
        action="update",
        before=before,
        after=row.guardrails,
        user_id=account.id,
    )
    await session.commit()
    await session.refresh(row)
    _invalidate_agent_cache(http_request, row.name)

    return [SafetyToggleResponse(**t) for t in await _safety_toggles(session, row)]


# ---------------------------------------------------------------------------
# Pause switch — "Turn your assistant off/on"
# ---------------------------------------------------------------------------


@router.post("/assistant/{domain_id}/pause", summary="Turn the assistant off")
async def pause_assistant(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep, http_request: Request
) -> PauseStateResponse:
    row = await _load_owned_domain(session, account, domain_id)
    if row.paused_at is None:
        row.paused_at = datetime.utcnow()
        await record_config_audit(
            session,
            domain=row.name,
            resource_type="pause_state",
            action="update",
            before={"is_live": True},
            after={"is_live": False},
            user_id=account.id,
        )
        await session.commit()
        _invalidate_agent_cache(http_request, row.name)
    return PauseStateResponse(is_live=False, paused_at=row.paused_at.isoformat())


@router.post("/assistant/{domain_id}/resume", summary="Turn the assistant back on")
async def resume_assistant(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep, http_request: Request
) -> PauseStateResponse:
    row = await _load_owned_domain(session, account, domain_id)
    if row.paused_at is not None:
        row.paused_at = None
        await record_config_audit(
            session,
            domain=row.name,
            resource_type="pause_state",
            action="update",
            before={"is_live": False},
            after={"is_live": True},
            user_id=account.id,
        )
        await session.commit()
        _invalidate_agent_cache(http_request, row.name)
    return PauseStateResponse(is_live=True, paused_at=None)


# ---------------------------------------------------------------------------
# Activity — plain-language change feed from DomainConfigAudit
# ---------------------------------------------------------------------------

_RESOURCE_TYPE_LABELS = {
    "llm_config": "how your assistant talks",
    "business_info": "your business info",
    "rule": "a house rule",
    "inline_tool": "a capability",
    "guardrails": "a safety setting",
    "pause_state": "whether your assistant is on",
}

_ACTION_VERBS = {"create": "added", "update": "changed", "delete": "removed"}


def _describe_audit_entry(entry: DomainConfigAudit) -> str:
    what = _RESOURCE_TYPE_LABELS.get(entry.resource_type, entry.resource_type)
    verb = _ACTION_VERBS.get(entry.action, entry.action)
    return f"You {verb} {what}"


@router.get("/assistant/{domain_id}/history", summary="Plain-language activity feed")
async def get_activity_feed(
    domain_id: str, account: CurrentBusinessOwner, session: SessionDep, limit: int = 50
) -> list[ActivityFeedEntry]:
    row = await _load_owned_domain(session, account, domain_id)
    result = await session.execute(
        select(DomainConfigAudit)
        .where(DomainConfigAudit.domain == row.name)
        .order_by(DomainConfigAudit.created_at.desc())
        .limit(min(limit, 200))
    )
    return [
        ActivityFeedEntry(
            id=entry.id,
            summary=_describe_audit_entry(entry),
            created_at=entry.created_at.isoformat(),
        )
        for entry in result.scalars().all()
    ]


# ---------------------------------------------------------------------------
# Owner-scoped chat session list/reopen — mirrors sessions.py's CurrentUser
# version, scoped to the account's own sessions instead.
# ---------------------------------------------------------------------------


def _session_response(chat_session: ChatSession) -> ChatSessionResponse:
    return ChatSessionResponse(
        id=chat_session.id,
        domain=chat_session.domain,
        title=chat_session.title,
        created_at=chat_session.created_at,
        updated_at=chat_session.updated_at,
    )


@router.get(
    "/sessions", summary="List the Business Owner's chat sessions, most recently active first"
)
async def list_owner_sessions(
    account: CurrentBusinessOwner, session: SessionDep
) -> list[ChatSessionResponse]:
    result = await session.execute(
        select(ChatSession)
        .where(ChatSession.user_id == account.id)
        .order_by(ChatSession.updated_at.desc())
    )
    return [_session_response(s) for s in result.scalars().all()]


@router.get("/sessions/{session_id}/messages", summary="Get message history for a session")
async def get_owner_session_messages(
    session_id: str, account: CurrentBusinessOwner, session: SessionDep
) -> list[dict[str, Any]]:
    chat_session = await session.get(ChatSession, session_id)
    if chat_session is None or chat_session.user_id != account.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="session not found")

    result = await session.execute(
        select(ChatMessage)
        .where(ChatMessage.session_id == session_id)
        .order_by(ChatMessage.created_at.asc())
    )
    return [
        {
            "id": m.id,
            "role": m.role,
            "text": m.text,
            "timestamp": m.created_at.isoformat(),
            "thinkingSteps": m.thinking_steps,
            "toolCalls": m.tool_calls,
        }
        for m in result.scalars().all()
    ]
