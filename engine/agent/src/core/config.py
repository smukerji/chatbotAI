"""Application settings, split by domain so each process only loads what it needs.

Mirrors apps/api/src/core/config.py's pattern: one BaseSettings subclass per
concern, each with its own env prefix, reading a shared .env at the app root.
"""

from __future__ import annotations

from enum import StrEnum
from functools import lru_cache
from typing import Annotated

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

DEFAULT_DIGEST_WAIT_SECONDS = 45.0


class Environment(StrEnum):
    LOCAL = "local"
    STAGING = "staging"
    PRODUCTION = "production"


class AppSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_", env_file=".env", extra="ignore")

    ENVIRONMENT: Environment = Environment.LOCAL
    PROJECT_NAME: str = "Torri Agent Engine"
    ENGINE_API_KEY: str = ""
    TORRI_APP_URL: str = "http://localhost:3000"
    """Base URL of the Torri app (chatbotAI) whose /api/engine/tools this engine calls."""
    """Shared secret the Torri app sends as X-Engine-Key on /engine/* calls.
    Empty = engine API disabled (every call 503)."""
    API_V1_STR: str = "/api/v1"
    LOG_LEVEL: str = "INFO"
    # apps/web's admin UI (login, domain/agent management) now calls this
    # service directly from the browser, not just server-to-server from
    # apps/api — CORS must allow its origin(s). Comma-separated.
    WEB_ORIGINS: str = "http://localhost:3000"

    PUBLIC_BASE_URL: str = "http://localhost:8100"
    """This server's own publicly reachable base URL. Deliberately not
    derived from request.url, which is unreliable behind a proxy without
    X-Forwarded-* handling."""

    AGENT_API_BASE_URL: str = ""
    """Where the agent's booking connector reaches this same service.

    Separate from PUBLIC_BASE_URL because the two answer different questions:
    that one is where a browser finds us, this one is where we find ourselves.
    Behind a load balancer or an ingress they differ, and routing an internal
    tool call back out through the public hostname adds a TLS handshake and a
    hairpin for no reason. Blank falls back to PUBLIC_BASE_URL."""

    AGENT_IDENTIFY_RATE_LIMIT: int = 10
    """Max identify_contact calls per (clinic, phone-or-email) per
    AGENT_IDENTIFY_RATE_WINDOW_SECONDS — see services/rate_limit.py, the one
    rate limit in this codebase. Not a security boundary on its own (this
    system identifies callers by phone/email match, with nothing stronger
    behind it, by design); this only brakes how fast a guessing script can
    cycle through numbers or addresses."""

    AGENT_IDENTIFY_RATE_WINDOW_SECONDS: int = 600

    @property
    def show_docs(self) -> bool:
        return self.ENVIRONMENT is not Environment.PRODUCTION

    @property
    def web_origins_list(self) -> list[str]:
        return [origin.strip() for origin in self.WEB_ORIGINS.split(",") if origin.strip()]


class DatabaseSettings(BaseSettings):
    """Direct Postgres access — shared with apps/api per the memory-ownership design
    (harness owns its own audit tables; reads apps/api-owned identity tables directly)."""

    model_config = SettingsConfigDict(env_prefix="DATABASE_", env_file=".env", extra="ignore")

    URL: str = "postgresql+asyncpg://postgres@localhost:5432/torri"
    ECHO: bool = False


class RedisSettings(BaseSettings):
    """Shared with apps/api — same instance, distinct keyspaces (mas:session:* owned
    by apps/api today, mas:memory:* owned by the harness's deepagents StoreBackend)."""

    model_config = SettingsConfigDict(env_prefix="REDIS_", env_file=".env", extra="ignore")

    URL: str = "redis://localhost:6382/0"
    ENABLED: bool = True
    SESSION_TTL_SECONDS: int = 24 * 60 * 60


class MemorySettings(BaseSettings):
    """Long-term store + short-term LangGraph checkpoints for agent memory.

    Default ``BACKEND=auto`` uses Redis when RediSearch is available (``FT.*``),
    otherwise Postgres — DKL dev ElastiCache is plain Redis, so auto lands on
    Postgres there while still using RedisSettings.URL for pub/sub cache
    invalidation."""

    model_config = SettingsConfigDict(env_prefix="MEMORY_", env_file=".env", extra="ignore")

    BACKEND: str = "auto"
    """``auto`` | ``redis`` | ``postgres`` — see open_memory_backends()."""
    STORE_PREFIX: str = "mas:memory:store"
    VECTOR_PREFIX: str = "mas:memory:vectors"
    CHECKPOINT_PREFIX: str = "mas:memory:checkpoint"
    CHECKPOINT_WRITE_PREFIX: str = "mas:memory:checkpoint_write"
    # Long-term memory entries expire after this many minutes of no reads
    # (refresh_on_read=True) unless a domain overrides it — bounds unbounded growth.
    LONG_TERM_TTL_MINUTES: int = 60 * 24 * 30  # 30 days
    EMBEDDING_DIMS: int = 1536  # text-embedding-3-small


# Vercel AI Gateway's openai-compatible endpoint. One key (vck_...) fronts
# every vendor it proxies; models are addressed as "creator/model" slugs.
# The US endpoint: the team's access policy requires Regional Hosting, and
# ai-gateway.vercel.sh answers 403. LLMSettings.VERCEL_BASE_URL overrides it.
VERCEL_AI_GATEWAY_BASE_URL = "https://us.ai-gateway.vercel.sh/v1"


class LLMSettings(BaseSettings):
    """Default provider/model for domains that don't specify their own — see
    src/core/llm.py's get_chat_model(), which any plugin/subagent can call with
    an explicit provider+model to override these defaults per call.

    Provider modes:
      1. Vercel AI Gateway (default) — PROVIDER=vercel, one key for every
         vendor, models addressed by their gateway slug ("creator/model", e.g.
         anthropic/claude-sonnet-4.5). Routed openai-compatible against
         VERCEL_AI_GATEWAY_BASE_URL; no per-vendor SDK key needed.
      2. Native (openai/anthropic/google_genai/...) — direct SDK, fastest,
         needs that vendor's own key
      3. LiteLLM proxy — set PROVIDER to any name LiteLLM supports +
         install langchain-litellm (``uv sync --extra litellm``)
    """

    # populate_by_name so the alias-bearing fields below (VERCEL_API_KEY,
    # GOOGLE_API_KEY, ...) can still be set by their field name — otherwise a
    # validation alias makes the field name itself unusable in a constructor.
    model_config = SettingsConfigDict(
        env_prefix="LLM_", env_file=".env", extra="ignore", populate_by_name=True
    )

    PROVIDER: str = "vercel"
    MODEL: str = "anthropic/claude-sonnet-4.5"
    API_KEY: str | None = None

    # Gateway / proxy override — when set, openai-compatible calls route
    # through this base URL instead of the vendor endpoint (self-hosted
    # LiteLLM proxy, custom reverse proxy, or a non-default gateway region).
    # Leave empty: PROVIDER=vercel already defaults to
    # VERCEL_AI_GATEWAY_BASE_URL, and every other provider calls its own SDK.
    GATEWAY_BASE_URL: str | None = None

    # Vercel AI Gateway key (vck_...). Accepted under either LLM_VERCEL_API_KEY
    # or the bare AI_GATEWAY_API_KEY the Vercel tooling itself writes, so a key
    # pulled with `vercel env pull` works without renaming.
    VERCEL_API_KEY: str | None = Field(
        default=None,
        validation_alias=AliasChoices("LLM_VERCEL_API_KEY", "AI_GATEWAY_API_KEY"),
    )
    # Vercel AI Gateway endpoint for PROVIDER=vercel calls only (the Torri app's
    # per-turn models included); AI_GATEWAY_BASE_URL is the name the app reads.
    # Unlike GATEWAY_BASE_URL it never reroutes other openai-compatible providers.
    VERCEL_BASE_URL: str = Field(
        default=VERCEL_AI_GATEWAY_BASE_URL,
        validation_alias=AliasChoices("LLM_VERCEL_BASE_URL", "AI_GATEWAY_BASE_URL"),
    )

    # Separate from the default chat API_KEY above — used by domain plugins that
    # need OpenAI directly (embeddings, summarization-style tools) regardless of
    # which provider LLM_PROVIDER points at, same split as apps/api.
    OPENAI_API_KEY: str | None = None
    ANTHROPIC_API_KEY: str | None = None
    # Unprefixed on purpose, like GOOGLE_API_KEY below — each SDK looks for
    # its own bare env var by convention, and matching that name here is what
    # lets pydantic-settings load it straight from .env (no LLM_ prefix).
    GOOGLE_API_KEY: str | None = Field(default=None, alias="GOOGLE_API_KEY")
    GROQ_API_KEY: str | None = Field(default=None, alias="GROQ_API_KEY")
    XAI_API_KEY: str | None = Field(default=None, alias="XAI_API_KEY")
    MISTRAL_API_KEY: str | None = Field(default=None, alias="MISTRAL_API_KEY")
    DEEPSEEK_API_KEY: str | None = Field(default=None, alias="DEEPSEEK_API_KEY")
    OPENROUTER_API_KEY: str | None = Field(default=None, alias="OPENROUTER_API_KEY")
    TOGETHER_API_KEY: str | None = Field(default=None, alias="TOGETHER_API_KEY")
    PERPLEXITY_API_KEY: str | None = Field(default=None, alias="PERPLEXITY_API_KEY")
    SUMMARIZATION_MODEL: str = "openai/gpt-4o-mini"
    # Small model that pulls lasting customer facts out of each message on channels that
    # prove who is writing ("provider/model"). Empty = off; the agent can still save facts.
    CUSTOMER_FACTS_MODEL: str = "openai/gpt-4.1-mini"
    EMBEDDING_PROVIDER: str = "auto"
    EMBEDDING_MODEL: str | None = None
    EMBEDDING_DIM: int = 384

    @field_validator(
        "API_KEY",
        "GATEWAY_BASE_URL",
        "VERCEL_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GOOGLE_API_KEY",
        "GROQ_API_KEY",
        "XAI_API_KEY",
        "MISTRAL_API_KEY",
        "DEEPSEEK_API_KEY",
        "OPENROUTER_API_KEY",
        "TOGETHER_API_KEY",
        "PERPLEXITY_API_KEY",
        mode="before",
    )
    @classmethod
    def blank_to_none(cls, v: str | None) -> str | None:
        return v or None


class McpAuthType(StrEnum):
    """How McpAuthManager authenticates against a connector's MCP server.

    LOGIN_PASSWORD: POST identifier/password to AUTH_URL, get back a token
    (+ optional refresh_token), refresh proactively before expiry — the
    clinic-backend's scheme, and the only one this harness supported until
    "attach any MCP server" required more. API_KEY: a static Bearer token,
    no login/refresh round trip. NONE: no Authorization header at all.
    TWO_STEP_BUSINESS_SCOPED: DKL's own two-tier scheme — the same
    identifier/password POST to AUTH_URL as LOGIN_PASSWORD (a shared
    "platform agent" login, not scoped to any clinic), then a second POST to
    BUSINESS_SCOPE_URL with {"businessId": BUSINESS_ID} bearing that first token,
    which narrows access to exactly one clinic id. The business-scoped token
    from that second step is what get_access_token() returns — exposed the
    same way every other auth type exposes its token."""

    LOGIN_PASSWORD = "login_password"
    API_KEY = "api_key"
    NONE = "none"
    TWO_STEP_BUSINESS_SCOPED = "two_step_business_scoped"


class McpConnectorSettings(BaseSettings):
    """Config for one MCP connector. Not a singleton — a domain plugin builds as
    many of these as it needs (one clinic tenant, one Gmail account, ...) and
    hands each to the generalized McpClient/McpAuthManager in src/connectors/.

    Every field is supplied explicitly by whoever builds the instance — YAML
    via connectors/loader.py's _settings_from_def, or a DB row via
    settings_from_connector_row. Deliberately NOT env-backed: this class used
    to carry env_prefix="MCP_"/env_file=".env" plus the clinic backend's own
    URL and credentials as defaults, which meant a bare McpConnectorSettings()
    silently resolved to real production credentials (configured=True) from
    .env — a footgun that mostly showed up in tests, one live auth call away
    from hitting a real tenant. Connector credentials now come from the
    database (see models/connector.py), so there is no ambient-env source to
    inherit from at all.
    """

    model_config = SettingsConfigDict(extra="ignore")

    URL: str = ""
    AUTH_TYPE: McpAuthType = McpAuthType.LOGIN_PASSWORD
    AUTH_URL: str = ""
    REFRESH_URL: str | None = None
    BUSINESS_SCOPE_URL: str | None = None
    """Tier-2 endpoint for TWO_STEP_BUSINESS_SCOPED — POST {"businessId":
    BUSINESS_ID} bearing the tier-1 token from AUTH_URL. Optional: falls back
    to swapping AUTH_URL's "/login" suffix for "/token-by-business-id" (DKL's
    actual shape), the same sibling-path derivation refresh_url below uses."""
    IDENTIFIER: str = ""
    PASSWORD: str = ""
    API_KEY: str = ""
    """Static Bearer token — only meaningful when AUTH_TYPE is api_key."""
    BUSINESS_ID: str = ""
    TOKEN_LIFETIME_MS: int = 30 * 60 * 1000
    TOKEN_REFRESH_BUFFER_MS: int = 2 * 60 * 1000

    @field_validator("REFRESH_URL", mode="before")
    @classmethod
    def blank_refresh_to_none(cls, v: str | None) -> str | None:
        return v or None

    @field_validator("BUSINESS_SCOPE_URL", mode="before")
    @classmethod
    def blank_business_scope_to_none(cls, v: str | None) -> str | None:
        return v or None

    @property
    def refresh_url(self) -> str:
        if self.REFRESH_URL:
            return self.REFRESH_URL
        base = self.AUTH_URL.removesuffix("/login").removesuffix("/")
        return f"{base}/refresh"

    @property
    def business_scope_url(self) -> str:
        if self.BUSINESS_SCOPE_URL:
            return self.BUSINESS_SCOPE_URL
        base = self.AUTH_URL.removesuffix("/login").removesuffix("/")
        return f"{base}/token-by-business-id"

    @property
    def configured(self) -> bool:
        if self.AUTH_TYPE in (McpAuthType.LOGIN_PASSWORD, McpAuthType.TWO_STEP_BUSINESS_SCOPED):
            return bool(self.IDENTIFIER and self.PASSWORD)
        if self.AUTH_TYPE == McpAuthType.API_KEY:
            return bool(self.API_KEY)
        return True


class ObservabilitySettings(BaseSettings):
    """LangSmith tracing — disabled by default until LANGSMITH_ENABLED and
    LANGSMITH_API_KEY are both set. Configurable: PROJECT lets you route this
    harness's traces to whatever LangSmith project you want (defaults to a
    harness-specific one, distinct from apps/api's "bellaverse-mas")."""

    model_config = SettingsConfigDict(
        env_prefix="LANGSMITH_",
        env_file=".env",
        extra="ignore",
        populate_by_name=True,
    )

    ENABLED: bool = Field(
        default=False,
        validation_alias=AliasChoices("LANGSMITH_TRACING", "LANGSMITH_ENABLED"),
    )
    API_KEY: str | None = None
    PROJECT: str = "torri-agent"
    ENDPOINT: str = "https://api.smith.langchain.com"
    WORKSPACE_ID: str | None = None
    TRACING_V2: bool = True
    SUFFIX_ENVIRONMENT: bool = False
    # Clinical transcripts and generated notes must never leave the regional
    # application database through observability exports. Traces retain safe
    # run metadata and provider usage instead.
    HIDE_INPUTS: bool = True
    HIDE_OUTPUTS: bool = True

    @field_validator("API_KEY", mode="before")
    @classmethod
    def blank_to_none(cls, v: str | None) -> str | None:
        return v or None

    @field_validator("WORKSPACE_ID", mode="before")
    @classmethod
    def blank_workspace_to_none(cls, v: str | None) -> str | None:
        return v or None

    @property
    def active(self) -> bool:
        return self.ENABLED and bool(self.API_KEY)


class LangfuseSettings(BaseSettings):
    """Langfuse tracing for the DKL harness only. A DKL turn traces here instead
    of LangSmith once both keys are set; every other domain keeps tracing to
    LangSmith. Mirrors dkl-ai-squad-whatsapp-ai-harness/src/config.py."""

    model_config = SettingsConfigDict(env_prefix="LANGFUSE_", env_file=".env", extra="ignore")

    PUBLIC_KEY: str | None = None
    SECRET_KEY: str | None = None
    # BASE_URL is the SDK's current name for the server URL; HOST is its
    # deprecated alias, still read so an older .env keeps working.
    BASE_URL: str | None = None
    HOST: str | None = None

    @field_validator("PUBLIC_KEY", "SECRET_KEY", "BASE_URL", "HOST", mode="before")
    @classmethod
    def blank_to_none(cls, v: str | None) -> str | None:
        if v is None:
            return None
        stripped = str(v).strip()
        return stripped or None

    @property
    def server_url(self) -> str | None:
        return self.BASE_URL or self.HOST

    @property
    def active(self) -> bool:
        return bool(self.PUBLIC_KEY and self.SECRET_KEY)


class AuthSettings(BaseSettings):
    """JWT signing + password-policy config for the harness's own user auth
    (separate from apps/api's Doctor model — see src/models/user.py). No
    default secret: a blank/missing JWT_SECRET_KEY is a hard-fail at startup
    (see core/security.py), since a guessable default would make every issued
    token forgeable."""

    model_config = SettingsConfigDict(env_prefix="JWT_", env_file=".env", extra="ignore")

    SECRET_KEY: str = ""
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 12  # 12 hours


class SecuritySettings(BaseSettings):
    """Encryption key for DB-stored MCP connector credentials (src/core/crypto.py).
    No default: a blank/missing key is a hard-fail the first time a credential
    is encrypted or decrypted, the same posture as AuthSettings.SECRET_KEY —
    a guessable default would make every stored credential recoverable."""

    model_config = SettingsConfigDict(env_prefix="SECURITY_", env_file=".env", extra="ignore")

    CREDENTIAL_ENCRYPTION_KEY: str = ""
    """A urlsafe-base64-encoded 32-byte key, as produced by
    `cryptography.fernet.Fernet.generate_key()`."""

    CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: str = ""
    """The key being rotated away from, kept readable during a rotation.

    Decryption tries the current key first, then this one, so setting a new
    CREDENTIAL_ENCRYPTION_KEY never breaks a running system mid-rotation —
    rows encrypted under either key stay readable. New writes always use the
    current key. Once POST /connectors/reencrypt reports zero rows remaining
    on the old key, clear this and the old key is fully retired.

    Without this, changing the key is a one-way door: every stored credential
    becomes permanently unrecoverable, which is what makes deleting the
    YAML/env fallback unsafe."""


class ChannelSettings(BaseSettings):
    """Operational settings for asynchronous provider channel delivery."""

    model_config = SettingsConfigDict(env_prefix="CHANNEL_", env_file=".env", extra="ignore")

    WEBHOOK_BASE_URL: str = ""
    WORKER_POLL_SECONDS: float = 1.0
    MAX_DELIVERY_ATTEMPTS: int = 5
    INBOUND_DEBOUNCE_SECONDS: float = 3.0
    TAKEOVER_IDLE_HOURS: float = 12.0
    """A chat a person took over returns to the agent after this long with no staff
    activity, so a forgotten takeover never leaves customers unanswered. 0 = never."""
    UNANSWERED_AFTER_SECONDS: int = 120
    """A customer message with no reply after this long is flagged as waiting."""
    """Quiet period before answering a WhatsApp text, so a burst of quick messages
    ("hi" / "I want" / "to book") becomes one agent turn. 0 disables."""
    APPROVAL_TTL_SECONDS: int = 15 * 60
    TELEGRAM_RICH_DRAFTS_ENABLED: bool = False
    """Opt-in enhancement only; durable editable messages remain the default."""

    @property
    def webhook_base_url(self) -> str:
        return self.WEBHOOK_BASE_URL.rstrip("/")


class WahaSettings(BaseSettings):
    """Connection settings for the WAHA WhatsApp gateway.

    WAHA is reached only over the internal Compose network. Its API key can
    send messages as every paired customer number, so the gateway is never
    published and the browser never calls it directly.
    """

    model_config = SettingsConfigDict(env_prefix="WAHA_", env_file=".env", extra="ignore")

    BASE_URL: str = "http://waha:3000"
    API_KEY: str = ""
    ENGINE: str = "NOWEB"
    """WebSocket engine. Browser engines run a Chromium per session, which does
    not fit one shared container hosting a session per domain."""
    REQUEST_TIMEOUT_SECONDS: float = 20.0
    ENABLE_POLL_APPROVALS: bool = True
    """Tappable approvals. Disable to fall back to numbered text replies."""

    @property
    def base_url(self) -> str:
        return self.BASE_URL.rstrip("/")

    @property
    def configured(self) -> bool:
        return bool(self.BASE_URL and self.API_KEY)


class WhatsAppCloudSettings(BaseSettings):
    """Settings for the official Meta WhatsApp Business Cloud API transport.

    Torri runs one Meta app, so its app secret (used to verify webhook signatures)
    lives here. Per-number phone number IDs and access tokens are stored encrypted on
    each ChannelConnection instead.
    """

    model_config = SettingsConfigDict(
        env_prefix="WHATSAPP_CLOUD_", env_file=".env", extra="ignore"
    )

    GRAPH_API_VERSION: str = "v21.0"
    GRAPH_BASE_URL: str = "https://graph.facebook.com"
    APP_ID: str = ""
    """Torri's Meta app id. With APP_SECRET it exchanges an Embedded Signup code for
    the business customer's token (server-side only)."""
    APP_SECRET: str = ""
    VERIFY_TOKEN: str = ""
    """App-level webhook verify token for the shared `/channel-webhooks/whatsapp-cloud`
    endpoint (one Meta app serving every business's number)."""
    REQUEST_TIMEOUT_SECONDS: float = 20.0


@lru_cache
def get_whatsapp_cloud_settings() -> WhatsAppCloudSettings:
    return WhatsAppCloudSettings()


def _is_direct_openai_key(value: str) -> bool:
    """Reject Vercel gateway credentials before they reach OpenAI's API."""
    return bool(value) and not value.startswith("vck_")


@lru_cache
def get_app_settings() -> AppSettings:
    return AppSettings()


@lru_cache
def get_database_settings() -> DatabaseSettings:
    return DatabaseSettings()


@lru_cache
def get_redis_settings() -> RedisSettings:
    return RedisSettings()


@lru_cache
def get_memory_settings() -> MemorySettings:
    return MemorySettings()


@lru_cache
def get_llm_settings() -> LLMSettings:
    return LLMSettings()


@lru_cache
def get_observability_settings() -> ObservabilitySettings:
    return ObservabilitySettings()


@lru_cache
def get_langfuse_settings() -> LangfuseSettings:
    return LangfuseSettings()


@lru_cache
def get_auth_settings() -> AuthSettings:
    return AuthSettings()


@lru_cache
def get_security_settings() -> SecuritySettings:
    return SecuritySettings()


@lru_cache
def get_channel_settings() -> ChannelSettings:
    return ChannelSettings()


@lru_cache
def get_waha_settings() -> WahaSettings:
    return WahaSettings()

