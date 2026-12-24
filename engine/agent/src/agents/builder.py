"""Assembles a real, runnable deepagents CompiledStateGraph from any
DomainPlugin — the piece that turns "here are subagents/tools/middleware/
config" into an actual create_deep_agent(...) call. Generic across domains:
nothing here is clinic-specific, so a future domain plugin gets a working
agent for free just by implementing DomainPlugin correctly.

Skills: deepagents' `skills=` paths are resolved against the agent's backend
root, not the real filesystem directly — so skill files are served through a
`FilesystemBackend(root_dir=..., virtual_mode=True)` mounted at `/skills/`
inside a CompositeBackend (virtual_mode=True is required; without it, the
backend allows absolute-path/`..` escapes past root_dir — see deepagents'
own deprecation warning). Long-term memory routes to `/memories/` on a
StoreBackend backed by the shared Redis AsyncRedisStore.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

from src.agents.messages_reducer import install_deepagents_messages_reducer_patch

install_deepagents_messages_reducer_patch()

from deepagents import create_deep_agent  # noqa: E402 — must follow the patch call above
from deepagents.backends import (  # noqa: E402
    CompositeBackend,
    FilesystemBackend,
    StoreBackend,
)

from src.core.llm import get_chat_model  # noqa: E402
from src.domains.config import agent_middleware  # noqa: E402

if TYPE_CHECKING:
    from typing import Any

    from deepagents.backends import BackendProtocol
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.language_models.chat_models import BaseChatModel
    from langgraph.checkpoint.base import BaseCheckpointSaver
    from langgraph.store.base import BaseStore

    from src.domains.base import DomainPlugin


def _skills_backend_root(skill_paths: list[str]) -> str | None:
    """All of a domain's skill files must live under one common directory —
    that directory becomes the FilesystemBackend's confined root. Raises if a
    domain's skills span multiple directories, since a single virtual_mode
    root can't serve two unrelated trees."""
    if not skill_paths:
        return None
    parents = {str(Path(p).resolve().parent) for p in skill_paths}
    if len(parents) > 1:
        raise ValueError(
            f"Domain skill files must share one parent directory, got: {sorted(parents)}"
        )
    return parents.pop()


def _build_backend(plugin: DomainPlugin, *, store: BaseStore | None) -> BackendProtocol:
    """The plugin's own backend() is the default (e.g. StateBackend for
    ephemeral working state); skills and long-term memory are routed on top
    of it via CompositeBackend when the plugin declares either."""
    config = plugin.config()
    routes: dict[str, BackendProtocol] = {}

    skills_root = _skills_backend_root(config.skills)
    if skills_root is not None:
        routes["/skills/"] = FilesystemBackend(root_dir=skills_root, virtual_mode=True)

    if store is not None:
        routes["/memories/"] = StoreBackend(store=store)

    default_backend = plugin.backend()
    if not routes:
        return default_backend
    return CompositeBackend(default=default_backend, routes=routes)


def _skills_relative_paths(skill_paths: list[str]) -> list[str]:
    """Real disk paths -> paths relative to the /skills/ backend mount, which
    is what create_deep_agent's skills= param actually expects."""
    if not skill_paths:
        return []
    root = Path(_skills_backend_root(skill_paths) or "")
    return [f"/skills/{Path(p).name}" for p in skill_paths] if root else []


def _root_scope_prompt(domain: str, extra_prompt: str = "", root_prompt: str = "") -> str:
    """Every subagent already carries this same instruction (see
    generic_plugin.py's _build_subagent) — but a request the root agent can
    answer without delegating to any subagent (no tool obviously fits, e.g.
    an off-topic question) never reaches a subagent's prompt at all. Without
    this, the root falls back to deepagents' own generic default prompt,
    which has no domain awareness whatsoever and will happily answer
    anything. This is the actual enforcement point for "stay on topic" —
    the subagent-level guardrail alone is not sufficient.

    `root_prompt` is the orchestrator's alone — it never reaches a subagent.
    A per-tenant briefing (see domains/clinic/context.py) belongs here rather
    than in `extra_prompt`, which _build_subagent appends to every specialist:
    the agent talking to the customer needs the whole picture, and a
    verification specialist re-reading one booking does not."""
    prompt = (
        f"You are the {domain!r} domain's agent. You only handle requests related to "
        f"{domain!r} — delegate to your subagents for anything in scope. If asked about "
        "something unrelated to this domain, say so briefly and decline rather than "
        "attempting it yourself."
    )
    for addition in (root_prompt, extra_prompt):
        if addition:
            prompt = f"{prompt}\n\n{addition}"
    return prompt


def _fallback_middleware(
    domain: str,
    provider: str | None,
    model_name: str | None,
    fallback_model: str | None,
    temperature: float | None,
) -> AgentMiddleware[Any, Any, Any] | None:
    """The fallback middleware for an agent, or None when there is nothing to
    fall back to (no fallback asked for, or the model already is it)."""
    if not fallback_model or fallback_model == model_name:
        return None
    from src.agents.model_fallback import LoggedModelFallback

    backup = get_chat_model(
        provider, fallback_model, temperature=temperature if temperature is not None else 0.7
    )
    return LoggedModelFallback(backup, domain=domain)


def build_agent(
    plugin: DomainPlugin,
    *,
    model: str | BaseChatModel | None = None,
    provider: str | None = None,
    model_name: str | None = None,
    temperature: float | None = 0.7,
    fallback_model: str | None = None,
    checkpointer: BaseCheckpointSaver[str] | None = None,
    store: BaseStore | None = None,
    extra_prompt: str = "",
    root_prompt: str = "",
) -> Any:
    """Build a compiled deepagents graph for one domain plugin. Call once per
    plugin (not per request) — callers should cache the result, since building
    involves no per-request state; conversation state lives in the
    checkpointer/store, threaded through at invoke time via config's thread_id.

    Model resolution: pass a pre-built BaseChatModel directly, or let this
    construct one via src.core.llm.get_chat_model(provider, model_name) — the
    model-agnostic, API-key-aware path. A bare "provider:model" string is
    accepted too but bypasses get_chat_model()'s key injection entirely
    (deepagents resolves strings itself via its own init_chat_model call), so
    prefer provider/model_name or a constructed model over a raw string
    whenever a provider needs an explicit key.

    fallback_model: a model name on the same provider that a failed model call
    is retried on, by the root agent and by every declared subagent (a Torri
    app turn on the owner's chosen gateway model; see model_fallback.py).
    """
    config = plugin.config()
    root_tools = list(plugin.tools())
    # Covers the root agent only — the orchestrator's own direct tool calls
    # (its inline tools plus repeated `task` delegations). Each subagent gets
    # its own separate stack from _build_subagent in generic_plugin.py.
    middleware = agent_middleware(plugin.middleware(), config.guardrails, root_tools)

    subagents = list(plugin.subagents())
    fallback = _fallback_middleware(plugin.name, provider, model_name, fallback_model, temperature)
    if fallback is not None:
        middleware.append(fallback)
        # deepagents gives a declared subagent only its own middleware, not the
        # root's. A compiled subagent ("runnable") has its graph already built.
        subagents = [
            sub
            if "runnable" in sub
            else {**sub, "middleware": [*sub.get("middleware", []), fallback]}
            for sub in subagents
        ]

    resolved_model: str | BaseChatModel = (
        model
        if model is not None
        else get_chat_model(
            provider,
            model_name,
            temperature=temperature,
            # One retry on the chosen model, then the fallback: an outage costs
            # the customer seconds, not a minute.
            **({"max_retries": 1} if fallback is not None else {}),
        )
    )

    return create_deep_agent(
        model=resolved_model,
        tools=list(plugin.tools()),
        subagents=subagents,
        middleware=middleware,
        system_prompt=_root_scope_prompt(
            plugin.name,
            extra_prompt,
            "\n\n".join(
                part
                for part in (getattr(plugin, "coordinator_prompt", lambda: "")(), root_prompt)
                if part
            ),
        ),
        skills=_skills_relative_paths(config.skills) or None,
        permissions=config.permissions or None,
        backend=_build_backend(plugin, store=store),
        checkpointer=checkpointer,
        store=store,
        name=f"{plugin.name}-agent",
    )
