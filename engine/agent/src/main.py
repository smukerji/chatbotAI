from __future__ import annotations

import asyncio
import contextlib
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import TYPE_CHECKING

import structlog
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from src.agents.runtime import AgentRuntime
from src.api.main import api_router
from src.channels.schema import require_current_channel_schema
from src.connectors.loader import load_connectors, load_db_catalog_connections, load_db_connectors
from src.core.config import get_app_settings
from src.core.crypto import require_credential_encryption_configured
from src.core.db import dispose_engine, get_sessionmaker
from src.core.logging import configure_logging
from src.core.observability import configure_observability
from src.core.security import require_jwt_secret_configured
from src.domains.loader import load_db_domains, load_domains_dir
from src.domains.registry import domain_registry
from src.memory.backends import open_memory_backends
from src.plugins.loader import load_db_plugins
from src.tools.builtins import BUILTIN_TOOLS
from src.tools.registry import inline_tool_registry

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from fastapi.routing import APIRoute

log = structlog.get_logger(__name__)

_CONFIG_DIR = Path(__file__).resolve().parent.parent / "config"


def custom_generate_unique_id(route: APIRoute) -> str:
    return f"{route.tags[0]}-{route.name}"


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    cfg = get_app_settings()
    configure_logging(cfg.LOG_LEVEL)
    configure_observability()

    # Fail loud on a bad deploy instead of a confusing 401/500 the first time
    # a login or connector-credential read actually needs the secret.
    require_jwt_secret_configured()
    require_credential_encryption_configured()

    # Auto-initialize database tables (including ChatMessage) if they do not exist
    from sqlalchemy import text

    from src.core.db import get_engine
    from src.models import Base

    engine = get_engine()
    async with engine.begin() as conn:
        if get_app_settings().ENVIRONMENT in {"local", "test"}:
            # Dev convenience only. Deployed environments get their schema from
            # `alembic upgrade head` (agent/alembic/versions), so a missing
            # migration fails loudly below instead of being silently papered over.
            await conn.run_sync(Base.metadata.create_all)
        else:
            has_version = (
                await conn.execute(text("SELECT to_regclass('alembic_version') IS NOT NULL"))
            ).scalar()
            if not has_version:
                raise RuntimeError(
                    "database schema is not migrated; run `alembic upgrade head` before starting"
                )
        try:
            await conn.execute(
                text(
                    "ALTER TABLE domain_catalog_connections ADD COLUMN IF NOT EXISTS auth_url VARCHAR DEFAULT '';"
                )
            )
            await conn.execute(
                text(
                    "ALTER TABLE connector_catalog ADD COLUMN IF NOT EXISTS mcp_url VARCHAR DEFAULT '';"
                )
            )
            await conn.execute(
                text(
                    "ALTER TABLE connector_catalog ADD COLUMN IF NOT EXISTS contract JSON DEFAULT '{}';"
                )
            )
            await conn.execute(
                text(
                    "ALTER TABLE domains ADD COLUMN IF NOT EXISTS mcp_tool_bindings JSON DEFAULT '[]';"
                )
            )
            await conn.execute(
                text("ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS execution_plan JSON;")
            )
        except Exception as exc:
            log.warning("db_schema_migration_notice", error=str(exc))
        if conn.dialect.name == "sqlite":
            # SQLite does not support ADD COLUMN IF NOT EXISTS. Keep this
            # narrow compatibility upgrade separate from the Postgres-style
            # statements above so existing local harness databases retain
            # their chat history when execution plans are introduced.
            columns = {
                row[1]
                for row in (await conn.execute(text("PRAGMA table_info(chat_messages)"))).all()
            }
            if "execution_plan" not in columns:
                await conn.execute(text("ALTER TABLE chat_messages ADD COLUMN execution_plan JSON"))
        await require_current_channel_schema(conn)

    # Domains and connectors are entirely config-driven (config/connectors.yaml,
    # config/domains/*.yaml) — registering them is cheap (no network call);
    # each ConfigDomainPlugin.ensure_ready() — which does hit its connector's
    # live MCP tools/list — happens lazily on first chat request instead, so
    # booting the service never depends on any connector being reachable.
    load_connectors(_CONFIG_DIR / "connectors.yaml")
    load_domains_dir(_CONFIG_DIR / "domains")

    # Register all builtins for name-based lookup. Visibility is enforced by
    # src.tools.policy (always-on + DomainDef.inline_tools allowlist).
    for tool in BUILTIN_TOOLS.values():
        inline_tool_registry.register_global(tool)
    log.info("builtin_tools_registered", tools=list(BUILTIN_TOOLS))

    # DB-created connectors/domains (via the admin API) load after their YAML
    # counterparts, into the same registries — a name colliding with a
    # YAML-loaded one is rejected at creation time (see
    # api/routes/connector_admin.py, domain_admin.py), so this never silently
    # overwrites one. Connectors load first since domain registration doesn't
    # depend on it, but it's the more natural read order (what a domain needs
    # must exist before the domain itself).
    async with get_sessionmaker()() as db_session:
        await load_db_connectors(db_session)
        # Catalog-connection-backed connectors — a separate table from the
        # older Connector rows above, loaded into the same registry so a
        # subagent's connector_ref resolves regardless of which table backs
        # it. Only rows with a real mcp_url and status=connected actually
        # register (see register_catalog_connection's docstring for why).
        await load_db_catalog_connections(db_session)
        # Plugins before domains: _build_plugin resolves a domain's wrapper to
        # find its connector, so a domain loaded first would silently fall back
        # to its own `connector` field and lose the standard-name mapping.
        await load_db_plugins(db_session)
        await load_db_domains(db_session)

    async with AsyncExitStack() as stack:
        memory = await open_memory_backends(stack)
        runtime = AgentRuntime(memory, redis=memory.redis)
        app.state.agent_runtime = runtime
        app.state.db_sessionmaker = get_sessionmaker()

        # Cross-worker cache coherence: the Dockerfile runs --workers 4, so
        # each worker needs to hear every other worker's domain-cache
        # invalidations, not just its own. See AgentRuntime.subscribe_invalidations.
        subscriber_task = asyncio.create_task(runtime.subscribe_invalidations())
        stack.push_async_callback(_cancel_task, subscriber_task)

        # Same cross-worker problem, for POST /chat/{session_id}/pause: the
        # worker that receives the pause request and the worker actually
        # streaming that session's tokens can be two different processes.
        # See AgentRuntime.subscribe_pause_requests.
        pause_subscriber_task = asyncio.create_task(runtime.subscribe_pause_requests())
        stack.push_async_callback(_cancel_task, pause_subscriber_task)

        log.info(
            "agent_harness_startup",
            environment=cfg.ENVIRONMENT,
            domains=domain_registry.names(),
        )
        yield
    await dispose_engine()
    log.info("agent_harness_shutdown")


async def _cancel_task(task: asyncio.Task[None]) -> None:
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


def create_app() -> FastAPI:
    cfg = get_app_settings()
    app = FastAPI(
        title=cfg.PROJECT_NAME,
        lifespan=lifespan,
        generate_unique_id_function=custom_generate_unique_id,
        openapi_url=f"{cfg.API_V1_STR}/openapi.json" if cfg.show_docs else None,
        docs_url="/docs" if cfg.show_docs else None,
        redoc_url="/redoc" if cfg.show_docs else None,
    )
    # apps/web's admin UI (login, domain/agent management) calls this service
    # directly from the browser now, not just server-to-server from apps/api
    # — scoped to configured origins only, not a wildcard.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.web_origins_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.include_router(api_router, prefix=cfg.API_V1_STR)
    return app


# Module-level instance is what `fastapi run src/main.py` looks for.
app = create_app()
