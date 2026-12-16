"""Long-term (vector-indexed) and short-term (checkpoint) agent memory.

Redis backends (AsyncRedisStore / AsyncRedisSaver) need RediSearch. When the
Redis instance is plain ElastiCache, ``MEMORY_BACKEND=auto`` falls back to
Postgres store/checkpointer while keeping a plain Redis client for pub/sub.

Both store and checkpointer are async context managers meant to stay open for
the process lifetime — see open_memory_backends(), called once from app lifespan.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any
from urllib.parse import urlparse, urlunparse

import redis.asyncio as redis_asyncio
import structlog
from langgraph.checkpoint.redis.aio import AsyncRedisSaver
from langgraph.store.redis.aio import AsyncRedisStore

from src.core.config import (
    LLMSettings,
    get_database_settings,
    get_llm_settings,
    get_memory_settings,
    get_redis_settings,
)
from src.core.llm_catalog import gateway_base_url

if TYPE_CHECKING:
    from contextlib import AsyncExitStack

    from langgraph.checkpoint.base import BaseCheckpointSaver
    from langgraph.store.base import BaseStore, IndexConfig

log = structlog.get_logger(__name__)

# Bounded so a network black-hole to Redis fails fast instead of hanging a
# request indefinitely — from_conn_string has no timeout kwarg, but redis-py
# reads socket_timeout/socket_connect_timeout as URL query params.
_REDIS_SOCKET_TIMEOUT_SECONDS = 5
_EMBEDDING_PROVIDER_ALIASES = {
    "gemini": "google_genai",
    "google": "google_genai",
}


def _with_socket_timeouts(url: str) -> str:
    parsed = urlparse(url)
    query = parsed.query
    extra = f"socket_timeout={_REDIS_SOCKET_TIMEOUT_SECONDS}&socket_connect_timeout={_REDIS_SOCKET_TIMEOUT_SECONDS}"
    new_query = f"{query}&{extra}" if query else extra
    return urlunparse(parsed._replace(query=new_query))


def _psycopg_conn_string(database_url: str) -> str:
    """LangGraph Postgres backends expect a psycopg URL, not SQLAlchemy's +asyncpg."""
    url = database_url.strip()
    for prefix in ("postgresql+asyncpg://", "postgresql+psycopg://"):
        if url.startswith(prefix):
            return "postgresql://" + url[len(prefix) :]
    return url


def _embedding_provider(llm: LLMSettings) -> str:
    configured = (llm.EMBEDDING_PROVIDER or "auto").strip().lower()
    provider = llm.PROVIDER if configured == "auto" else configured
    return _EMBEDDING_PROVIDER_ALIASES.get(provider.strip().lower(), provider.strip().lower())


def _embedding_api_key(llm: LLMSettings, provider: str) -> str | None:
    if provider == "vercel":
        return llm.VERCEL_API_KEY or llm.API_KEY
    if provider == "openai":
        return llm.OPENAI_API_KEY or (llm.API_KEY if llm.PROVIDER == "openai" else None)
    if provider == "google_genai":
        return llm.GOOGLE_API_KEY or (
            llm.API_KEY
            if _EMBEDDING_PROVIDER_ALIASES.get(llm.PROVIDER, llm.PROVIDER) == "google_genai"
            else None
        )
    return None


def _embedding_index_config() -> IndexConfig | None:
    """Build vector memory only for the selected embedding provider.

    A missing or unsupported embedding provider intentionally leaves durable
    memory as a plain key-value store. Checkpoints and explicitly stored memory
    still work; only semantic similarity search is unavailable.
    """
    llm = get_llm_settings()
    provider = _embedding_provider(llm)
    api_key = _embedding_api_key(llm, provider)
    if not api_key:
        log.info(
            "memory_vector_index_disabled",
            reason="selected embedding provider has no API key",
            provider=provider,
        )
        return None

    memory = get_memory_settings()
    embeddings: Any
    if provider in ("vercel", "openai"):
        from langchain_openai import OpenAIEmbeddings

        # Both speak the OpenAI embeddings protocol; the gateway just needs a
        # base_url and slug-qualified model names (openai/text-embedding-3-small).
        gateway = gateway_base_url(provider)
        default_model = (
            "openai/text-embedding-3-small" if provider == "vercel" else "text-embedding-3-small"
        )
        embeddings = OpenAIEmbeddings(
            model=llm.EMBEDDING_MODEL or default_model,
            openai_api_key=api_key,
            # Field name, not its "base_url" alias — mypy checks the signature.
            openai_api_base=gateway,
            dimensions=memory.EMBEDDING_DIMS,
        )
    elif provider == "google_genai":
        from langchain_google_genai import GoogleGenerativeAIEmbeddings

        embeddings = GoogleGenerativeAIEmbeddings(
            model=llm.EMBEDDING_MODEL or "gemini-embedding-001",
            api_key=api_key,
            output_dimensionality=memory.EMBEDDING_DIMS,
        )
    else:
        log.info(
            "memory_vector_index_disabled",
            reason="embedding provider is not supported for vector memory",
            provider=provider,
        )
        return None

    return {
        "dims": memory.EMBEDDING_DIMS,
        "embed": embeddings,
        "fields": ["text"],
    }


async def _redis_search_available(redis_url: str) -> bool:
    client: redis_asyncio.Redis = redis_asyncio.from_url(redis_url)  # type: ignore[no-untyped-call]
    try:
        await client.execute_command("FT._LIST")
        return True
    except redis_asyncio.ResponseError:
        return False
    finally:
        await client.aclose()


@dataclass
class MemoryBackends:
    """Long-lived handles — hold these for the process lifetime, close via
    AsyncExitStack at shutdown. Pass `store`/`checkpointer` straight through to
    create_deep_agent(...) or a domain plugin's StoreBackend."""

    store: BaseStore
    checkpointer: BaseCheckpointSaver
    redis: redis_asyncio.Redis
    """Plain Redis client (same instance/URL) for uses that aren't the
    LangGraph store/checkpointer — currently AgentRuntime's cross-worker
    cache-invalidation pub/sub channel (src/agents/runtime.py)."""


async def _open_redis_client(stack: AsyncExitStack, redis_url: str) -> redis_asyncio.Redis:
    client: redis_asyncio.Redis = redis_asyncio.from_url(redis_url)  # type: ignore[no-untyped-call]
    stack.push_async_callback(client.aclose)
    return client


async def _open_redis_memory_backends(stack: AsyncExitStack) -> MemoryBackends:
    redis = get_redis_settings()
    memory = get_memory_settings()
    redis_url = _with_socket_timeouts(redis.URL)
    index_config = _embedding_index_config()

    store = await stack.enter_async_context(
        AsyncRedisStore.from_conn_string(
            redis_url,
            index=index_config,
            ttl={"default_ttl": memory.LONG_TERM_TTL_MINUTES, "refresh_on_read": True},
            store_prefix=memory.STORE_PREFIX,
            vector_prefix=memory.VECTOR_PREFIX,
        )
    )
    await store.setup()

    checkpointer = await stack.enter_async_context(
        AsyncRedisSaver.from_conn_string(
            redis_url,
            checkpoint_prefix=memory.CHECKPOINT_PREFIX,
            checkpoint_write_prefix=memory.CHECKPOINT_WRITE_PREFIX,
        )
    )
    await checkpointer.asetup()

    redis_client = await _open_redis_client(stack, redis_url)

    log.info(
        "memory_backends_ready",
        backend="redis",
        store_prefix=memory.STORE_PREFIX,
        checkpoint_prefix=memory.CHECKPOINT_PREFIX,
        vector_search=index_config is not None,
    )
    return MemoryBackends(store=store, checkpointer=checkpointer, redis=redis_client)


async def _open_postgres_memory_backends(stack: AsyncExitStack) -> MemoryBackends:
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    from langgraph.store.postgres.aio import AsyncPostgresStore

    redis = get_redis_settings()
    redis_url = _with_socket_timeouts(redis.URL)
    conn_string = _psycopg_conn_string(get_database_settings().URL)
    index_config = _embedding_index_config()

    store = await stack.enter_async_context(
        AsyncPostgresStore.from_conn_string(conn_string, index=index_config)
    )
    await store.setup()

    checkpointer = await stack.enter_async_context(AsyncPostgresSaver.from_conn_string(conn_string))
    await checkpointer.setup()

    redis_client = await _open_redis_client(stack, redis_url)

    log.info(
        "memory_backends_ready",
        backend="postgres",
        vector_search=index_config is not None,
    )
    return MemoryBackends(store=store, checkpointer=checkpointer, redis=redis_client)


async def open_memory_backends(stack: AsyncExitStack) -> MemoryBackends:
    """Open store + checkpointer under the given AsyncExitStack.

    Call once from the FastAPI lifespan; reuse the returned handles for every
    request rather than reopening per-request."""
    memory = get_memory_settings()
    backend = memory.BACKEND.strip().lower()

    if backend == "auto":
        redis = get_redis_settings()
        if await _redis_search_available(_with_socket_timeouts(redis.URL)):
            backend = "redis"
        else:
            log.info("memory_backend_auto_fallback", from_backend="redis", to_backend="postgres")
            backend = "postgres"

    if backend == "postgres":
        return await _open_postgres_memory_backends(stack)
    if backend == "redis":
        return await _open_redis_memory_backends(stack)

    raise ValueError(
        f"Unsupported MEMORY_BACKEND: {memory.BACKEND!r} (expected auto, redis, or postgres)"
    )
