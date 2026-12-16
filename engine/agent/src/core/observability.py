"""Observability — LangSmith for the portal, Langfuse for the DKL harness.

A DKL turn traces to Langfuse instead of LangSmith once Langfuse keys are set;
LangSmith is muted for that turn's context. Every other domain, Scribe and the
compiled wiki keep tracing to LangSmith. With no Langfuse keys, DKL turns trace
to LangSmith like any other domain.

Langfuse wiring follows dkl-ai-squad-whatsapp-ai-harness/src/tracing.py.
"""

from __future__ import annotations

import os
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import TYPE_CHECKING, Any, cast

import structlog

from src.core.config import get_app_settings, get_langfuse_settings, get_observability_settings

if TYPE_CHECKING:
    from collections.abc import Iterator

log = structlog.get_logger(__name__)

_CONFIGURED = False

# Per-turn identifiers so post-graph work (the DKL reply-scan judge) can
# attach to the same Langfuse session as agent-harness-chat. Set once in
# build_turn_context; default None for every path that never starts a turn.
_trace_session_id: ContextVar[str | None] = ContextVar("trace_session_id", default=None)
_trace_user_id: ContextVar[str | None] = ContextVar("trace_user_id", default=None)

# True while this context runs a DKL turn that traces to Langfuse. Read by
# langgraph_invoke_config, so the agent graph and the judge calls that run
# after it (reply/hit scans) land in the same backend without each caller
# having to know which one is active.
_langfuse_turn: ContextVar[bool] = ContextVar("langfuse_turn", default=False)
# True once this context has muted LangSmith, so a later non-Langfuse turn in
# the same context can restore it without touching a value someone else set.
_langsmith_muted: ContextVar[bool] = ContextVar("langsmith_muted", default=False)


class _NoopObservation:
    """Stand-in when Langfuse is off or its client failed to start — callers
    still call update() so a missing backend never branches the business
    logic."""

    def update(self, **_kwargs: Any) -> None:
        return None


def _set_langsmith_muted(muted: bool) -> None:
    """Mute (or restore) LangSmith's env-driven tracing for this context.

    LANGSMITH_TRACING is process-wide, so the only way to keep one turn out of
    LangSmith is langsmith's per-context override. It has no public setter
    (`tracing_context` is block-scoped, and the judge calls run after the
    graph), hence the contextvar. tests/test_observability.py pins this
    against the installed langsmith."""
    if muted == _langsmith_muted.get():
        return
    try:
        from langsmith._internal._context import _TRACING_ENABLED
    except ImportError:
        log.warning("langsmith_mute_unavailable")
        return
    _TRACING_ENABLED.set(False if muted else None)
    _langsmith_muted.set(muted)


def set_turn_trace_context(
    *, session_id: str | None, user_id: str | None = None, langfuse: bool = False
) -> None:
    """Bind this turn's session/user and tracing backend to the context.

    `langfuse=True` marks a DKL turn: it traces to Langfuse (when keys are
    set) and LangSmith is muted for it. Any other turn keeps LangSmith.

    The agent graph already gets session/user via langgraph_invoke_config. The
    reply-scan judge runs after that graph ends, so it cannot nest as a
    child span — it starts its own observation and joins the same Langfuse
    session through these values."""
    _trace_session_id.set(session_id)
    _trace_user_id.set(user_id)
    use_langfuse = langfuse and get_langfuse_settings().active
    _langfuse_turn.set(use_langfuse)
    _set_langsmith_muted(use_langfuse)


@contextmanager
def langfuse_observation(
    *,
    name: str,
    as_type: str = "span",
    input: Any = None,
    metadata: dict[str, Any] | None = None,
    tags: list[str] | None = None,
) -> Iterator[Any]:
    """Best-effort Langfuse observation. Yields a no-op when Langfuse is
    inactive or the client cannot start — a tracing failure must never
    change the caller's result (same posture as compiled_wiki_tracing)."""
    if not get_langfuse_settings().active:
        yield _NoopObservation()
        return

    try:
        from langfuse import get_client, propagate_attributes

        client = get_client()
        observation_cm = client.start_as_current_observation(
            name=name,
            as_type=cast("Any", as_type),
            input=input,
            metadata=metadata,
        )
    except Exception:
        log.warning("langfuse_observation_failed", name=name, exc_info=True)
        yield _NoopObservation()
        return

    session_id = _trace_session_id.get()
    user_id = _trace_user_id.get()
    attr_kwargs: dict[str, Any] = {}
    if session_id:
        attr_kwargs["session_id"] = session_id
    if user_id:
        attr_kwargs["user_id"] = user_id
    if tags:
        attr_kwargs["tags"] = tags

    with observation_cm as observation:
        if attr_kwargs:
            with propagate_attributes(**attr_kwargs):
                yield observation
        else:
            yield observation


def resolve_langsmith_project_name() -> str:
    """Project name used for tracing export.

    A configured project name is used exactly by default. Deployments that
    want separate local/staging projects can opt into the suffix explicitly.
    """
    settings = get_observability_settings()
    app = get_app_settings()
    project = settings.PROJECT
    if settings.SUFFIX_ENVIRONMENT and app.ENVIRONMENT.value != "production":
        project = f"{project}-{app.ENVIRONMENT.value}"
    return project


def langsmith_project_candidates() -> list[str]:
    """Projects to query for traces — resolved (env-suffixed) name plus the
    base project name, in case older runs were traced before the env suffix
    was introduced or before ENVIRONMENT was set as expected."""
    settings = get_observability_settings()
    resolved = resolve_langsmith_project_name()
    base = settings.PROJECT
    names: list[str] = []
    for name in (resolved, base):
        if name not in names:
            names.append(name)
    return names


def ensure_langsmith_project(*, api_key: str | None = None, project_name: str | None = None) -> str:
    """Create the LangSmith project if it doesn't exist yet, so traces show up
    in the UI immediately instead of silently going to an unlisted project."""
    from langsmith import Client

    name = project_name or resolve_langsmith_project_name()
    key = api_key or get_observability_settings().API_KEY
    if not key:
        return name

    client = Client(api_key=key)
    if not client.has_project(project_name=name):
        client.create_project(name, description="Bellaverse agent-harness traces", upsert=True)
        log.info("langsmith_project_created", project=name)
    return name


@lru_cache(maxsize=1)
def _langfuse_callback(public_key: str, secret_key: str, host: str | None) -> Any:
    from langfuse import Langfuse
    from langfuse.langchain import CallbackHandler

    Langfuse(public_key=public_key, secret_key=secret_key, host=host)
    return CallbackHandler(public_key=public_key)


def _configure_langsmith(*, _force: bool) -> None:
    global _CONFIGURED
    settings = get_observability_settings()
    if not settings.active:
        log.debug("langsmith_tracing_disabled")
        _CONFIGURED = True
        return

    tracing_value = "true" if settings.TRACING_V2 else "false"
    hide_inputs = "true" if settings.HIDE_INPUTS else "false"
    hide_outputs = "true" if settings.HIDE_OUTPUTS else "false"
    os.environ["LANGSMITH_TRACING"] = tracing_value
    os.environ["LANGCHAIN_TRACING_V2"] = tracing_value
    os.environ["LANGSMITH_API_KEY"] = settings.API_KEY or ""
    os.environ["LANGCHAIN_API_KEY"] = settings.API_KEY or ""
    os.environ["LANGSMITH_ENDPOINT"] = settings.ENDPOINT
    os.environ["LANGCHAIN_ENDPOINT"] = settings.ENDPOINT
    if settings.WORKSPACE_ID:
        os.environ["LANGSMITH_WORKSPACE_ID"] = settings.WORKSPACE_ID
    os.environ["LANGSMITH_HIDE_INPUTS"] = hide_inputs
    os.environ["LANGCHAIN_HIDE_INPUTS"] = hide_inputs
    os.environ["LANGSMITH_HIDE_OUTPUTS"] = hide_outputs
    os.environ["LANGCHAIN_HIDE_OUTPUTS"] = hide_outputs

    from langsmith import utils as langsmith_utils

    cast("Any", langsmith_utils.get_env_var).cache_clear()
    langsmith_utils.get_tracer_project.cache_clear()

    project = ensure_langsmith_project(api_key=settings.API_KEY)
    os.environ["LANGCHAIN_PROJECT"] = project
    os.environ["LANGSMITH_PROJECT"] = project

    log.info("langsmith_tracing_enabled", project=project)
    _CONFIGURED = True


def configure_observability(*, force: bool = False) -> None:
    """Apply tracing configuration once per process (idempotent)."""
    global _CONFIGURED
    if _CONFIGURED and not force:
        return

    langfuse_settings = get_langfuse_settings()
    if langfuse_settings.active:
        log.info(
            "langfuse_tracing_enabled",
            scope="dkl",
            host=langfuse_settings.server_url or "default",
        )

    # Langfuse never replaces LangSmith process-wide: only DKL turns use it
    # (see set_turn_trace_context), so LangSmith is always configured.
    _configure_langsmith(_force=force)


def langgraph_invoke_config(
    *,
    run_name: str,
    metadata: dict[str, Any] | None = None,
    tags: list[str] | None = None,
    session_id: str | None = None,
    user_id: str | None = None,
) -> dict[str, Any]:
    """Build a LangGraph RunnableConfig with tracing metadata attached: the
    Langfuse callback inside a DKL turn (see set_turn_trace_context), LangSmith
    tags everywhere else."""
    config: dict[str, Any] = {"run_name": run_name}
    if metadata:
        config["metadata"] = dict(metadata)

    resolved_session_id = session_id or _trace_session_id.get()
    resolved_user_id = user_id or _trace_user_id.get()

    if _langfuse_turn.get():
        langfuse_settings = get_langfuse_settings()
        try:
            callback = _langfuse_callback(
                langfuse_settings.PUBLIC_KEY or "",
                langfuse_settings.SECRET_KEY or "",
                langfuse_settings.server_url,
            )
        except Exception:
            log.exception("langfuse_initialization_failed")
            return config

        invoke_metadata = dict(config.get("metadata", {}))
        if resolved_session_id:
            invoke_metadata["langfuse_session_id"] = resolved_session_id
        if resolved_user_id:
            invoke_metadata["langfuse_user_id"] = resolved_user_id
        config["metadata"] = invoke_metadata
        config["callbacks"] = [*config.get("callbacks", []), callback]
        return config

    settings = get_observability_settings()
    resolved_tags = list(tags or [])
    if settings.active:
        resolved_tags.append(f"project:{settings.PROJECT}")
    if resolved_tags:
        config["tags"] = resolved_tags
    return config
