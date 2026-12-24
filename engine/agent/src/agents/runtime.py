"""Process-wide agent runtime: memory backends + built agent cache, held on
app.state for the lifespan of the process. Building a deepagents graph
resolves subagents/tools from live MCP calls (via DomainPlugin.ensure_ready()),
so agents are built once per domain and reused across requests rather than
rebuilt per chat turn.

Cache coherence across workers: the Dockerfile runs --workers 4, so a single
container is already several independent processes, each with its own
in-process _agents dict *and* its own in-process domain_registry (see
src/domains/registry.py — also process-local, populated at startup from DB
by load_db_domains and mutated in-process by register_db_domain/unregister).
invalidate_domain() clears the *local* agent cache and publishes to a shared
Redis pub/sub channel, tagged with whether this was a deletion; every
process (via subscribe_invalidations, started once from main.py's lifespan)
hears every other process's invalidation and brings its own domain_registry
entry in line — re-fetching the row and registering it for a create/update,
or unregistering outright for a deletion (never inferred from a missing
row, since YAML-only domains have no row by design and must not be dropped)
— then clears its own local agent-cache entry too. So a domain created,
edited, or deleted by one worker takes effect on all workers, not just
whichever one happened to serve the write.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import TYPE_CHECKING, Any

import structlog

from src.agents.builder import build_agent
from src.agents.vanilla_builder import build_vanilla_agent
from src.domains.registry import domain_registry

if TYPE_CHECKING:
    from langgraph.checkpoint.base import BaseCheckpointSaver
    from langgraph.store.base import BaseStore
    from redis.asyncio import Redis

    from src.domains.config import DomainConfig
    from src.domains.schema import SubagentConnectorRef
    from src.memory.backends import MemoryBackends
    from src.tools.policy import ToolRuntimeConfig

log = structlog.get_logger(__name__)

INVALIDATION_CHANNEL = "mas:agent-harness:domain-invalidated"
PAUSE_CHANNEL = "mas:agent-harness:chat-pause"


def _exception_from_cancellation(exc: BaseException) -> bool:
    """True when `exc` (or its cause/context chain) is task cancellation.

    redis-py's pubsub.listen() often surfaces shutdown cancellation as a
    ConnectionError (or similar) with CancelledError as __cause__ after
    disconnect-on-error cleanup — not as a bare CancelledError."""
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        if isinstance(current, asyncio.CancelledError):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


class AgentRuntime:
    """Owns the compiled-agent cache. One instance lives on app.state."""

    def __init__(self, memory: MemoryBackends, *, redis: Redis | None = None) -> None:
        self._memory = memory
        self._agents: dict[str, Any] = {}
        self._redis = redis
        self._publish_tasks: set[asyncio.Task[None]] = set()
        # In-flight chat generations this *process* is actually running,
        # keyed by session_id (== LangGraph thread_id). Same cross-worker
        # problem as _agents above: the Dockerfile's --workers 4 means the
        # request that calls request_pause and the task actually streaming
        # tokens can land on two different processes, so a local dict alone
        # isn't enough — see request_pause/subscribe_pause_requests.
        self._active_streams: dict[str, asyncio.Task[None]] = {}

    @property
    def store(self) -> BaseStore:
        """The shared long-term memory store — exposed so routes (chat.py)
        can read/write behavioral memory directly without reaching past
        AgentRuntime into MemoryBackends themselves."""
        return self._memory.store

    @property
    def checkpointer(self) -> BaseCheckpointSaver[str]:
        """The shared thread checkpointer — exposed so a caller with no turn to run
        (DKL's `/new`, issue #136) can read whether a thread is paused without
        compiling an agent, which would rebuild the domain plugin's shared state."""
        return self._memory.checkpointer

    @property
    def redis(self) -> Redis | None:
        """Exposed so /health/ready can ping Redis directly instead of
        reaching into the private _redis attribute."""
        return self._redis

    async def get_agent(
        self,
        domain: str,
        *,
        extra_prompt: str = "",
        specialist_prompt: str | None = None,
        root_prompt: str = "",
        prompt_overrides: dict[str, str] | None = None,
        connector_overrides: dict[str, SubagentConnectorRef] | None = None,
        disabled_tools_by_connection: dict[str, set[str]] | None = None,
        llm_provider: str | None = None,
        llm_model: str | None = None,
        llm_temperature: float | None = 0.7,
        llm_fallback_model: str | None = None,
        inline_tool_overlays: dict[str, ToolRuntimeConfig] | None = None,
        common_agent_enabled: bool | None = None,
        enabled_overrides: dict[str, bool] | None = None,
        interrupt_overrides: dict[str, list[str]] | None = None,
        live_revision: int = 1,
    ) -> Any:
        """Build or reuse a compiled agent for `domain`.

        Cache key includes behavior prompt, the root-only tenant briefing,
        subagent prompt overrides,
        subagent connector-binding overrides, per-connection disabled-tool
        sets, LLM params (fallback model included), inline-tool overlay fingerprints, common-agent
        enablement, and per-subagent enabled/disabled state so admin edits
        take effect on the next turn without a process restart.
        """
        overrides_key = tuple(sorted((prompt_overrides or {}).items()))
        connector_overrides_key = tuple(
            sorted(
                (name, ref.catalog_entry_id, ref.connection_id)
                for name, ref in (connector_overrides or {}).items()
            )
        )
        disabled_tools_key = tuple(
            sorted(
                (connection_id, tuple(sorted(names)))
                for connection_id, names in (disabled_tools_by_connection or {}).items()
            )
        )
        overlay_key = tuple(
            sorted(
                (
                    name,
                    cfg.enabled,
                    json.dumps(cfg.config or {}, sort_keys=True, default=str),
                )
                for name, cfg in (inline_tool_overlays or {}).items()
            )
        )
        enabled_overrides_key = tuple(sorted((enabled_overrides or {}).items()))
        interrupt_overrides_key = tuple(
            sorted(
                (name, tuple(sorted(tools))) for name, tools in (interrupt_overrides or {}).items()
            )
        )
        config_key = f"{domain}:r{live_revision}:{hash((extra_prompt, specialist_prompt, root_prompt, overrides_key, connector_overrides_key, disabled_tools_key, llm_provider, llm_model, llm_temperature, llm_fallback_model, overlay_key, common_agent_enabled, enabled_overrides_key, interrupt_overrides_key))}"

        plugin = domain_registry.resolve(domain)
        if hasattr(plugin, "ensure_ready"):
            await plugin.ensure_ready(
                store=self._memory.store,
                extra_prompt=specialist_prompt if specialist_prompt is not None else extra_prompt,
                prompt_overrides=prompt_overrides,
                connector_overrides=connector_overrides,
                disabled_tools_by_connection=disabled_tools_by_connection,
                inline_tool_overlays=inline_tool_overlays,
                common_agent_enabled=common_agent_enabled,
                enabled_overrides=enabled_overrides,
                interrupt_overrides=interrupt_overrides,
            )

        # The tool catalog is part of the key, not just the config above: a
        # connector gaining or losing a tool server-side changes the agent's
        # actual capabilities while every config input stays identical, so a
        # config-only key would keep serving a graph built against the old
        # catalog until something unrelated changed. Resolved after
        # ensure_ready() because that is what fetches the live tool list.
        cache_key = f"{config_key}:t{self._tool_fingerprint(plugin)}"
        if cache_key in self._agents:
            return self._agents[cache_key]

        # Explicit agent_mode routing — react → vanilla ReAct builder.
        # multi_agent always goes through build_agent (create_deep_agent), even
        # when a subagent declares interrupt_on: nested HITL is a first-class
        # deepagents feature (HumanInTheLoopMiddleware attached per-subagent by
        # generic_plugin.py's _build_subagent), and LangGraph surfaces an
        # interrupt raised inside a subgraph on the parent's top-level state
        # the same way regardless of nesting depth — turn.py's resume path
        # already reads existing_state.interrupts generically, with no
        # root-vs-nested special case. Flattening every tool onto one root
        # ReAct agent used to be how this repo worked around that, but it
        # defeats the whole point of the subagent split (booking-agent is
        # supposed to be the only agent holding a write tool) and multiplies
        # graph steps: agent_middleware() creates one extra graph node per
        # distinct tool for per_tool_call_limit, so flattening 20 tools onto
        # one agent costs ~20x the steps that splitting them across 5
        # subagents does.
        agent_mode = getattr(plugin, "agent_mode", None) or (
            "react" if not plugin.subagents() else "multi_agent"
        )
        if agent_mode == "react":
            agent = build_vanilla_agent(
                plugin,
                provider=llm_provider,
                model_name=llm_model,
                temperature=llm_temperature,
                checkpointer=self._memory.checkpointer,
                store=self._memory.store,
                extra_prompt=extra_prompt,
                root_prompt=root_prompt,
            )
        else:
            agent = build_agent(
                plugin,
                provider=llm_provider,
                model_name=llm_model,
                temperature=llm_temperature,
                fallback_model=llm_fallback_model,
                checkpointer=self._memory.checkpointer,
                store=self._memory.store,
                extra_prompt=extra_prompt,
                root_prompt=root_prompt,
            )

        self._agents[cache_key] = agent
        log.info(
            "agent_built",
            domain=domain,
            agent_mode=agent_mode,
            provider=llm_provider,
            model=llm_model,
            live_revision=live_revision,
        )
        return agent

    @staticmethod
    def _tool_fingerprint(plugin: Any) -> int:
        """Stable hash of every tool name the agent would be built with — root
        tools plus each subagent's own.

        Deliberately tolerant: a CompiledSubAgent exposes no `tools` key, and a
        plugin may raise if its tools aren't resolvable yet. Either case
        contributes nothing rather than failing the turn — a coarser
        fingerprint only costs an extra rebuild, while an exception here would
        take down every chat request for the domain.
        """
        names: list[str] = []
        with contextlib.suppress(Exception):  # see docstring
            names.extend(getattr(tool, "name", "") or "" for tool in plugin.tools())
        with contextlib.suppress(Exception):  # see docstring
            for subagent in plugin.subagents():
                if not isinstance(subagent, dict):
                    continue
                names.append(f"@{subagent.get('name', '')}")
                names.extend(
                    getattr(tool, "name", "") or "" for tool in (subagent.get("tools") or [])
                )
        return hash(tuple(sorted(names)))

    def _clear_local(self, domain: str) -> int:
        """Drop cached graphs for `domain` in *this* process only. Cache keys
        are `{domain}:{hash(...)}`; matching by prefix avoids leaving stale
        tool/prompt graphs alive until process restart."""
        prefix = f"{domain}:"
        stale = [key for key in self._agents if key.startswith(prefix)]
        for key in stale:
            del self._agents[key]
        if stale:
            log.info("agent_cache_invalidated", domain=domain, cleared=len(stale))
        return len(stale)

    def invalidate_domain(self, domain: str, *, deleted: bool = False) -> int:
        """Drop cached graphs for `domain` after seed/create/config/delete
        changes, and tell every other worker process to do the same via
        Redis pub/sub. Safe to call with no Redis client configured (falls
        back to local-only invalidation) — callers/tests that don't care
        about multi-worker coherence don't need to set one up.

        `deleted=True` only for an actual domain deletion (domain_admin.py's
        delete_domain) — it tells other workers to drop the domain from
        their registry outright rather than re-fetch it, since a deleted
        domain has no DB row left to re-fetch."""
        cleared = self._clear_local(domain)
        if self._redis is not None:
            # Fire-and-forget: publishing is best-effort — a subscriber that
            # misses this message will still self-heal on the *next* edit to
            # the same domain, and the writer's own process is already
            # correct via _clear_local above regardless of publish success.
            # Task kept in _publish_tasks so it isn't garbage-collected
            # mid-flight, and removed again once it finishes.
            task = asyncio.create_task(self._publish_invalidation(domain, deleted=deleted))
            self._publish_tasks.add(task)
            task.add_done_callback(self._publish_tasks.discard)
        return cleared

    async def _publish_invalidation(self, domain: str, *, deleted: bool) -> None:
        if self._redis is None:
            return
        try:
            payload = json.dumps({"domain": domain, "deleted": deleted})
            await self._redis.publish(INVALIDATION_CHANNEL, payload)
        except Exception:
            log.exception("agent_cache_invalidation_publish_failed", domain=domain)

    @staticmethod
    async def _resync_domain_from_db(domain: str) -> None:
        """Bring *this* process's DomainRegistry entry for `domain` in line
        with the DB before touching the agent cache.

        invalidate_domain() only ever clears the compiled-agent cache — it
        never touches domain_registry itself. That's fine for the process
        that made the change (it already called register_db_domain
        directly), but every *other* worker only hears "domain X changed".
        Without this, a domain created or updated on one worker
        (--workers 4, so 4 independent processes and 4 independent
        in-memory registries) stays UnknownDomainError on the other three
        until the container restarts and re-runs load_db_domains for every
        process from scratch. Re-querying here turns that into "self-heals
        on the next chat turn" instead.

        Deliberately does NOT unregister when the row is missing: this
        method only ever runs for deleted=False messages (see
        subscribe_invalidations), and a config-override endpoint
        (domain_config.py) calls invalidate_domain for YAML-only domains
        too — those have no `domains` table row by design, not because
        they were deleted. Actual deletions carry deleted=True and are
        handled separately, without a DB round-trip."""
        from sqlalchemy import select

        from src.core.db import get_sessionmaker
        from src.domains.loader import register_db_domain
        from src.models.domain import Domain

        async with get_sessionmaker()() as session:
            row = (
                await session.execute(select(Domain).where(Domain.name == domain))
            ).scalar_one_or_none()
        if row is not None:
            register_db_domain(row)

    async def subscribe_invalidations(self) -> None:
        """Run for the process lifetime (as a background task started from
        main.py's lifespan): listen for other workers' invalidations,
        resync domain_registry from the DB (or drop the entry outright for
        a deletion), and clear this process's local cache to match. Never
        raises — a subscriber connection drop is logged and the loop exits;
        the process keeps serving with whatever's in its local cache (same
        degraded-but-functional posture as today, not a new failure mode)."""
        if self._redis is None:
            return
        pubsub = self._redis.pubsub()
        try:
            await pubsub.subscribe(INVALIDATION_CHANNEL)
            async for message in pubsub.listen():
                if message["type"] != "message":
                    continue
                raw = message["data"]
                if isinstance(raw, bytes):
                    raw = raw.decode()
                try:
                    payload = json.loads(raw)
                    domain = payload["domain"]
                    deleted = bool(payload.get("deleted"))
                except (json.JSONDecodeError, KeyError, TypeError):
                    # Tolerate a bare domain-name payload (e.g. mid-deploy,
                    # briefly mixed old/new code across workers).
                    domain = raw
                    deleted = False
                try:
                    if deleted:
                        domain_registry.unregister(domain)
                    else:
                        await self._resync_domain_from_db(domain)
                except Exception:
                    # A resync failure must not stop this worker from at
                    # least clearing its stale cache below, and must not
                    # kill the subscriber loop for every future invalidation.
                    log.exception("agent_domain_resync_failed", domain=domain, deleted=deleted)
                self._clear_local(domain)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if _exception_from_cancellation(exc):
                raise asyncio.CancelledError() from exc
            log.exception("agent_cache_invalidation_subscriber_failed")
        finally:
            # Avoid async-with here: pubsub.__aexit__ can raise during shutdown
            # and mask the CancelledError we want lifespan cleanup to swallow.
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await pubsub.aclose()  # type: ignore[no-untyped-call]  # redis-py ships untyped here despite py.typed

    def get_domain_config(self, domain: str) -> DomainConfig:
        """A domain's DomainConfig (skills/guardrails/behavioral_memory)."""
        return domain_registry.resolve(domain).config()

    def register_stream(self, session_id: str, task: asyncio.Task[None]) -> None:
        """Called by chat.py's start_chat_stream as soon as a turn's producer
        task is created, so a pause request arriving mid-generation has
        something to cancel."""
        self._active_streams[session_id] = task

    def unregister_stream(self, session_id: str, task: asyncio.Task[None]) -> None:
        """Only clears the entry if it's still *this* task — a resume that
        raced in and registered a newer task for the same session_id must not
        be dropped by the older task's own cleanup running late."""
        if self._active_streams.get(session_id) is task:
            del self._active_streams[session_id]

    async def request_pause(self, session_id: str) -> bool:
        """Cancel session_id's in-flight generation if this process is the
        one running it, and publish to every other worker process in case
        it isn't (Dockerfile runs --workers 4 — the pause request and the
        generation itself can land on different processes). Returns whether
        *this* process found and cancelled a task; a caller that wants to
        know whether pausing worked at all should treat "found nothing
        locally" as inconclusive, not as failure, since the owning worker may
        answer via the Redis fan-out a moment later."""
        task = self._active_streams.get(session_id)
        paused_locally = task is not None and not task.done()
        if paused_locally:
            assert task is not None
            task.cancel()
        if self._redis is not None:
            publish_task = asyncio.create_task(self._publish_pause(session_id))
            self._publish_tasks.add(publish_task)
            publish_task.add_done_callback(self._publish_tasks.discard)
        return paused_locally

    async def _publish_pause(self, session_id: str) -> None:
        if self._redis is None:
            return
        try:
            await self._redis.publish(PAUSE_CHANNEL, session_id)
        except Exception:
            log.exception("chat_pause_publish_failed", session_id=session_id)

    async def subscribe_pause_requests(self) -> None:
        """Run for the process lifetime (started from main.py's lifespan,
        alongside subscribe_invalidations): hear pause requests that landed
        on a sibling worker and cancel this process's own copy of that
        session's generation, if it's running one. Same never-raises /
        cancellation-handling posture as subscribe_invalidations — see that
        method's docstring."""
        if self._redis is None:
            return
        pubsub = self._redis.pubsub()
        try:
            await pubsub.subscribe(PAUSE_CHANNEL)
            async for message in pubsub.listen():
                if message["type"] != "message":
                    continue
                session_id = message["data"]
                if isinstance(session_id, bytes):
                    session_id = session_id.decode()
                task = self._active_streams.get(session_id)
                if task is not None and not task.done():
                    task.cancel()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if _exception_from_cancellation(exc):
                raise asyncio.CancelledError() from exc
            log.exception("chat_pause_subscriber_failed")
        finally:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await pubsub.aclose()  # type: ignore[no-untyped-call]  # redis-py ships untyped here despite py.typed
