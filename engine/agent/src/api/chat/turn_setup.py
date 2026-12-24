"""Published-domain turn preparation shared by internal and public chat."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from sqlalchemy import select

from src.agents.execution_plan import create_execution_plan
from src.agents.model_fallback import FALLBACK_MODEL
from src.agents.session_tracking import record_chat_message, record_session_turn
from src.agents.turn import TurnContext, build_turn_context
from src.connectors.loader import catalog_connection_registry_name, lazy_register_catalog_connection
from src.core.llm_catalog import VERCEL_PROVIDER
from src.domains.behavior_prompt import HARNESS_CONVERSATION_STANDARDS
from src.domains.deployment import deployment_status, live_config
from src.domains.disabled_tools import build_disabled_tools_by_connection
from src.domains.registry import domain_registry
from src.domains.schema import SubagentConnectorRef
from src.models.chat_message import ChatMessage
from src.tools.policy import ToolRuntimeConfig

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.agents.runtime import AgentRuntime
    from src.schemas.chat import ChatRequest


@dataclass(frozen=True)
class PreparedChatTurn:
    agent: Any | None
    context: TurnContext | None
    session_id: str
    user_message_id: str
    execution_plan: dict[str, Any] | None
    # Kept for callers that branch on a pre-computed answer; Torri v2 has no
    # fast path yet, so this is always None.
    fast_execution: Any | None = None


@dataclass(frozen=True)
class TurnModel:
    """A model chosen for one turn instead of the published snapshot's `llm`
    model: the Torri app sends its bot's model with every message (chatbotAI
    #125), so the owner's Settings apply on the next message with no publish.
    Always a Vercel AI Gateway name ("anthropic/claude-sonnet-5.6"); a failed
    call is retried on the fallback model (see agents/model_fallback.py)."""

    model: str
    temperature: float | None = None
    """None sends no temperature: the model doesn't accept one."""
    provider: str = VERCEL_PROVIDER


def behavior_prompt_from_snapshot(snapshot: dict[str, Any]) -> str:
    """Render the published snapshot without consulting editable draft rows."""
    sections = [f"# Conversation standards\n\n{HARNESS_CONVERSATION_STANDARDS}"]
    llm = snapshot.get("llm") or {}
    if prompt := str(llm.get("global_system_prompt") or "").strip():
        sections.append(f"# Global guidance\n\n{prompt}")
    skills = [item for item in snapshot.get("skills", []) if item.get("enabled")]
    if skills:
        sections.append(
            "# Active domain skills\n\n"
            "These are active system instructions. When a request matches a skill, follow its "
            "steps and required response format. Do not claim a skill was followed unless the "
            "response satisfies its instructions.\n\n"
            + "\n\n".join(
                f"## Skill: {item['name']}\n{item.get('instructions', '')}".strip()
                for item in skills
            )
        )
    rules = [item for item in snapshot.get("rules", []) if item.get("enabled")]
    if rules:
        sections.append(
            "# Policy rules\n\n"
            + "\n".join(
                f"- IF {item.get('condition', '')} THEN {item.get('action', '')}".strip()
                for item in rules
            )
        )
    return "\n\n".join(sections)


async def prepare_published_chat_turn(
    request: ChatRequest,
    *,
    user_id: str,
    session: AsyncSession,
    runtime: AgentRuntime,
    snapshot_override: dict[str, Any] | None = None,
    revision_override: int | None = None,
    turn_model: TurnModel | None = None,
) -> PreparedChatTurn:
    """Resolve one new turn against immutable live configuration and live credentials.
    `turn_model` replaces the snapshot's model for this turn's agent and plan."""
    session_id = request.session_id or str(uuid4())
    request.user_id = user_id
    definition = getattr(domain_registry.resolve(request.domain), "_definition", None)
    await record_session_turn(
        session,
        session_id=session_id,
        user_id=user_id,
        domain=request.domain,
        message=request.message,
    )
    user_message_id = str(uuid4())
    await _record_user_input(session, request, session_id, user_message_id)

    deployment, _ = await deployment_status(session, request.domain)
    snapshot = snapshot_override or live_config(deployment.live_snapshot)
    live_revision = revision_override if revision_override is not None else deployment.live_revision

    agent = await _published_agent(
        runtime, request.domain, session, snapshot, live_revision, turn_model
    )
    context = await build_turn_context(
        request,
        runtime=runtime,
        agent=agent,
        session_id=session_id,
        user_message_id=user_message_id,
    )
    plan = await _execution_plan(
        session, request, session_id, _turn_llm(snapshot, turn_model), definition
    )
    return PreparedChatTurn(agent, context, session_id, user_message_id, plan)


async def _record_user_input(
    session: AsyncSession, request: ChatRequest, session_id: str, user_message_id: str
) -> None:
    if request.message:
        await record_chat_message(
            session,
            session_id=session_id,
            role="user",
            text=request.message,
            message_id=user_message_id,
        )
    elif request.resume:
        await record_chat_message(
            session,
            session_id=session_id,
            role="user",
            text=f"[Resumed session with decision: {', '.join(item.type for item in request.resume)}]",
        )
    elif request.resume_paused:
        await record_chat_message(
            session, session_id=session_id, role="user", text="[Resumed generation after pause]"
        )


def _turn_llm(snapshot: dict[str, Any], turn_model: TurnModel | None) -> dict[str, Any]:
    """The snapshot's `llm` settings, with this turn's model in place of its own."""
    llm = dict(snapshot.get("llm") or {})
    if turn_model is not None:
        llm["model_provider"] = turn_model.provider
        llm["model_name"] = turn_model.model
        llm["temperature"] = turn_model.temperature
    return llm


async def _published_agent(
    runtime: AgentRuntime,
    domain: str,
    session: AsyncSession,
    snapshot: dict[str, Any],
    live_revision: int,
    turn_model: TurnModel | None = None,
) -> Any:
    connector_overrides = {
        item["subagent_name"]: SubagentConnectorRef(
            catalog_entry_id=item["catalog_entry_id"], connection_id=item["connection_id"]
        )
        for item in snapshot.get("subagent_connectors", [])
    }
    for ref in connector_overrides.values():
        await lazy_register_catalog_connection(
            session,
            catalog_connection_registry_name(domain, ref.catalog_entry_id, ref.connection_id),
        )
    llm = _turn_llm(snapshot, turn_model)
    definition = getattr(domain_registry.resolve(domain), "_definition", None)
    common_agent_enabled = (
        bool(snapshot["common_agent_enabled"])
        if snapshot.get("common_agent_enabled") is not None
        else bool(getattr(definition, "common_agent_enabled", True))
    )
    # The coordinator needs the published global policy bundle. Specialists
    # receive only their generated role XML and the short shared runtime
    # contract; giving every specialist every skill used to dominate turn
    # latency and blur their capability boundaries.
    behavior_prompt = behavior_prompt_from_snapshot(snapshot)

    return await runtime.get_agent(
        domain,
        extra_prompt=behavior_prompt,
        specialist_prompt="",
        root_prompt="",
        prompt_overrides={
            item["subagent_name"]: item["system_prompt"]
            for item in snapshot.get("subagent_prompts", [])
        },
        connector_overrides=connector_overrides,
        disabled_tools_by_connection=await build_disabled_tools_by_connection(
            session, domain=domain
        ),
        llm_provider=llm.get("model_provider"),
        llm_model=llm.get("model_name"),
        llm_temperature=turn_model.temperature
        if turn_model is not None
        else float(llm.get("temperature", 0.7)),
        llm_fallback_model=FALLBACK_MODEL if turn_model is not None else None,
        inline_tool_overlays={
            item["tool_name"]: ToolRuntimeConfig(
                enabled=bool(item.get("enabled", True)), config=dict(item.get("config") or {})
            )
            for item in snapshot.get("inline_tools", [])
        }
        or None,
        common_agent_enabled=common_agent_enabled,
        enabled_overrides={
            item["subagent_name"]: bool(item.get("enabled", True))
            for item in snapshot.get("subagent_enabled", [])
        }
        or None,
        interrupt_overrides=None,
        live_revision=live_revision,
    )


async def _execution_plan(
    session: AsyncSession,
    request: ChatRequest,
    session_id: str,
    llm: dict[str, Any],
    definition: Any,
) -> dict[str, Any] | None:
    del definition  # reserved for per-domain planner policy
    if request.message:
        return await create_execution_plan(
            request.message,
            provider=llm.get("model_provider"),
            model_name=llm.get("model_name"),
            # A turn model with no temperature doesn't accept one.
            temperature=0 if llm.get("temperature", 0) is not None else None,
        )
    if request.resume:
        return (
            await session.execute(
                select(ChatMessage.execution_plan)
                .where(ChatMessage.session_id == session_id, ChatMessage.role == "agent")
                .order_by(ChatMessage.created_at.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
    return None
