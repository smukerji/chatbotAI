"""VanillaAgent builder — single-agent ReAct graph without deepagents
subagent orchestration.

Used when DomainDef.agent_mode == "react". Built via langchain.agents.create_agent
(the same middleware-aware builder deepagents' create_deep_agent uses internally
for its own root/subagent nodes — see deepagents/graph.py), with checkpointer,
store, the plugin's system_prompt (VanillaDomainPlugin), and guardrail
middleware assembled from plugin.config().guardrails exactly as build_agent()
does for multi_agent domains (src/agents/builder.py). Deliberately not
langgraph.prebuilt.create_react_agent, which has no middleware= parameter and
would silently make react-mode agents unguardable.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from langchain.agents import create_agent

from src.core.llm import get_chat_model
from src.domains.config import agent_middleware

if TYPE_CHECKING:
    from langchain_core.language_models.chat_models import BaseChatModel
    from langgraph.checkpoint.base import BaseCheckpointSaver
    from langgraph.store.base import BaseStore

    from src.domains.base import DomainPlugin


def build_vanilla_agent(
    plugin: DomainPlugin,
    *,
    model: str | BaseChatModel | None = None,
    provider: str | None = None,
    model_name: str | None = None,
    temperature: float | None = 0.7,
    checkpointer: BaseCheckpointSaver[str] | None = None,
    store: BaseStore | None = None,
    extra_prompt: str = "",
    root_prompt: str = "",
) -> Any:
    """Build a compiled, middleware-aware ReAct graph for one domain.

    Only ever called for agent_mode == 'react', whose plugins always return
    an empty subagents() list (see VanillaDomainPlugin.subagents) — there is
    no nested-subagent tool set to flatten here."""
    resolved_model: str | BaseChatModel = (
        model
        if model is not None
        else get_chat_model(provider, model_name, temperature=temperature)
    )

    system_prompt = getattr(plugin, "system_prompt", None) or (
        f"You are the assistant for the '{plugin.name}' domain. "
        "Use your available tools to answer questions accurately. "
        "If asked about something off-topic, decline politely."
    )
    # root_prompt first: it is the per-tenant briefing, and it never reaches a
    # subagent (see agents/builder.py::_root_scope_prompt for why).
    if root_prompt:
        system_prompt = f"{system_prompt}\n\n{root_prompt}"
    if extra_prompt:
        system_prompt = f"{system_prompt}\n\n{extra_prompt}"

    config = plugin.config()
    tools = list(plugin.tools())
    # Previously omitted per_tool_call_limit_middleware, so a react domain's
    # configured per-tool cap was silently ignored — the mode where it matters
    # most, since one agent holds every tool with no subagent split to bound
    # the blast radius. Shared helper so this can't drift out of sync again.
    middleware = agent_middleware(plugin.middleware(), config.guardrails, tools)
    # create_deep_agent ships summarization in its own base stack; create_agent
    # does not, so without this a react domain has nothing bounding context
    # growth — and react is the mode where it bites hardest, since one agent
    # holds every tool and there is no subagent split isolating heavy results.
    # Built from the resolved model so the trigger tracks that model's real
    # context window rather than a fixed token count that goes stale whenever a
    # domain overrides the model.
    if config.guardrails.summarize_react_history and not isinstance(resolved_model, str):
        from deepagents.middleware.summarization import create_summarization_middleware

        # The plugin's own backend, so any offloaded history lands in the same
        # place the rest of this domain's agent state does.
        middleware.append(
            create_summarization_middleware(model=resolved_model, backend=plugin.backend())
        )

    return create_agent(
        model=resolved_model,
        tools=tools,
        system_prompt=system_prompt,
        middleware=middleware,
        checkpointer=checkpointer,
        store=store,
    )
