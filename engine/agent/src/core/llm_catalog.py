"""Curated LLM provider/model catalog for admin UIs and config validation.

Native routing still supports every provider init_chat_model knows (see
NATIVE_PROVIDERS); this module is the *product* list shown in Studio plus
credential-readiness helpers.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

import structlog

from src.core.config import VERCEL_AI_GATEWAY_BASE_URL, get_llm_settings

log = structlog.get_logger(__name__)

# Not one of init_chat_model's own providers: "vercel" is this codebase's
# name for Vercel AI Gateway, which get_chat_model routes as openai-compatible
# (openai SDK + gateway base_url + gateway key). Kept out of NATIVE_PROVIDERS
# on purpose so is_native_provider() keeps meaning "init_chat_model knows it".
VERCEL_PROVIDER = "vercel"

# Providers that speak the OpenAI wire protocol, so GATEWAY_BASE_URL (or the
# Vercel gateway default) can legitimately be injected as base_url. Sending an
# openai-shaped base_url to ChatAnthropic/ChatGoogle would just break them.
OPENAI_COMPATIBLE_PROVIDERS: frozenset[str] = frozenset(
    {VERCEL_PROVIDER, "openai", "azure_openai", "openrouter", "together", "deepseek"}
)

# Providers init_chat_model can construct directly (without LiteLLM).
NATIVE_PROVIDERS: frozenset[str] = frozenset(
    {
        "anthropic",
        "anthropic_bedrock",
        "azure_ai",
        "azure_openai",
        "baseten",
        "bedrock",
        "bedrock_converse",
        "cohere",
        "deepseek",
        "fireworks",
        "google_anthropic_vertex",
        "google_genai",
        "google_vertexai",
        "groq",
        "huggingface",
        "ibm",
        "meta",
        "mistralai",
        "nvidia",
        "ollama",
        "openai",
        "openrouter",
        "perplexity",
        "together",
        "upstage",
        "xai",
    }
)

# LLMSettings attribute names for keys we store under LLM_* in .env
# (every entry from google_genai on is unprefixed on LLMSettings so
# pydantic-settings loads it from the bare env var, same name the SDK
# expects — without this, api_key_for() falls through to a bare
# os.environ.get() that never sees a value that's only in .env).
PROVIDER_SETTINGS_KEY_FIELD: dict[str, str] = {
    "vercel": "VERCEL_API_KEY",
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "google_genai": "GOOGLE_API_KEY",
    "groq": "GROQ_API_KEY",
    "xai": "XAI_API_KEY",
    "mistralai": "MISTRAL_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "together": "TOGETHER_API_KEY",
    "perplexity": "PERPLEXITY_API_KEY",
}

# Process-env names LangChain / providers typically read.
PROVIDER_ENV_KEY: dict[str, str] = {
    "vercel": "AI_GATEWAY_API_KEY",
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "google_genai": "GOOGLE_API_KEY",
    "groq": "GROQ_API_KEY",
    "xai": "XAI_API_KEY",
    "mistralai": "MISTRAL_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "together": "TOGETHER_API_KEY",
    "perplexity": "PERPLEXITY_API_KEY",
}


@dataclass(frozen=True)
class CatalogModel:
    id: str
    label: str


@dataclass(frozen=True)
class CatalogProvider:
    id: str
    label: str
    default_model: str
    models: tuple[CatalogModel, ...]


_CATALOG: tuple[CatalogProvider, ...] = (
    CatalogProvider(
        id="vercel",
        label="Vercel AI Gateway",
        default_model="anthropic/claude-sonnet-4.5",
        models=(
            CatalogModel("anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5"),
            CatalogModel("anthropic/claude-haiku-4.5", "Claude Haiku 4.5"),
            CatalogModel("anthropic/claude-opus-4.5", "Claude Opus 4.5"),
            CatalogModel("openai/gpt-5.5", "GPT-5.5"),
            CatalogModel("openai/gpt-5-nano", "GPT-5 nano"),
            CatalogModel("openai/gpt-4.1", "GPT-4.1"),
            CatalogModel("openai/gpt-4o", "GPT-4o"),
            CatalogModel("openai/gpt-4o-mini", "GPT-4o mini"),
            CatalogModel("google/gemini-2.5-pro", "Gemini 2.5 Pro"),
            CatalogModel("google/gemini-2.5-flash", "Gemini 2.5 Flash"),
            CatalogModel("xai/grok-4.1-fast-reasoning", "Grok 4.1 Fast"),
            CatalogModel("mistral/mistral-large-3", "Mistral Large 3"),
            CatalogModel("meta/llama-3.3-70b", "Llama 3.3 70B"),
            CatalogModel("deepseek/deepseek-v3.2", "DeepSeek V3.2"),
        ),
    ),
    CatalogProvider(
        id="openai",
        label="OpenAI",
        default_model="gpt-5.5",
        models=(
            CatalogModel("gpt-5.5", "GPT-5.5"),
            CatalogModel("gpt-5-nano", "GPT-5 nano"),
            CatalogModel("gpt-5.4", "GPT-5.4"),
            CatalogModel("gpt-4.1", "GPT-4.1"),
            CatalogModel("gpt-4o", "GPT-4o"),
            CatalogModel("gpt-4o-mini", "GPT-4o mini"),
            CatalogModel("o4-mini", "o4-mini"),
        ),
    ),
    CatalogProvider(
        id="anthropic",
        label="Anthropic",
        default_model="claude-sonnet-4-6",
        models=(
            CatalogModel("claude-sonnet-4-6", "Claude Sonnet 4.6"),
            CatalogModel("claude-opus-4-6", "Claude Opus 4.6"),
            CatalogModel("claude-haiku-4-5", "Claude Haiku 4.5"),
            CatalogModel("claude-3-5-sonnet-latest", "Claude 3.5 Sonnet"),
            CatalogModel("claude-3-5-haiku-latest", "Claude 3.5 Haiku"),
        ),
    ),
    CatalogProvider(
        id="google_genai",
        label="Google Gemini",
        default_model="gemini-2.5-flash",
        models=(
            CatalogModel("gemini-2.5-pro", "Gemini 2.5 Pro"),
            CatalogModel("gemini-2.5-flash", "Gemini 2.5 Flash"),
            CatalogModel("gemini-2.0-flash", "Gemini 2.0 Flash"),
        ),
    ),
    CatalogProvider(
        id="groq",
        label="Groq",
        default_model="llama-3.3-70b-versatile",
        models=(
            CatalogModel("llama-3.3-70b-versatile", "Llama 3.3 70B"),
            CatalogModel("llama-3.1-8b-instant", "Llama 3.1 8B Instant"),
            CatalogModel("mixtral-8x7b-32768", "Mixtral 8x7B"),
        ),
    ),
    CatalogProvider(
        id="xai",
        label="xAI",
        default_model="grok-3",
        models=(
            CatalogModel("grok-3", "Grok 3"),
            CatalogModel("grok-3-mini", "Grok 3 Mini"),
            CatalogModel("grok-2-latest", "Grok 2"),
        ),
    ),
    CatalogProvider(
        id="mistralai",
        label="Mistral AI",
        default_model="mistral-large-latest",
        models=(
            CatalogModel("mistral-large-latest", "Mistral Large"),
            CatalogModel("mistral-small-latest", "Mistral Small"),
            CatalogModel("open-mistral-nemo", "Mistral Nemo"),
        ),
    ),
    CatalogProvider(
        id="deepseek",
        label="DeepSeek",
        default_model="deepseek-chat",
        models=(
            CatalogModel("deepseek-chat", "DeepSeek Chat"),
            CatalogModel("deepseek-reasoner", "DeepSeek Reasoner"),
        ),
    ),
    CatalogProvider(
        id="openrouter",
        label="OpenRouter",
        default_model="openai/gpt-4o",
        models=(
            CatalogModel("openai/gpt-4o", "OpenAI GPT-4o"),
            CatalogModel("anthropic/claude-sonnet-4", "Claude Sonnet 4"),
            CatalogModel("google/gemini-2.5-flash", "Gemini 2.5 Flash"),
        ),
    ),
    CatalogProvider(
        id="ollama",
        label="Ollama (local)",
        default_model="llama3.2",
        models=(
            CatalogModel("llama3.2", "Llama 3.2"),
            CatalogModel("llama3.1", "Llama 3.1"),
            CatalogModel("mistral", "Mistral"),
            CatalogModel("qwen2.5", "Qwen 2.5"),
        ),
    ),
    CatalogProvider(
        id="together",
        label="Together AI",
        default_model="meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
        models=(
            CatalogModel(
                "meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo",
                "Llama 3.1 70B Turbo",
            ),
            CatalogModel(
                "meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo",
                "Llama 3.1 8B Turbo",
            ),
        ),
    ),
    CatalogProvider(
        id="perplexity",
        label="Perplexity",
        default_model="sonar-pro",
        models=(
            CatalogModel("sonar-pro", "Sonar Pro"),
            CatalogModel("sonar", "Sonar"),
        ),
    ),
)

_BY_ID: dict[str, CatalogProvider] = {p.id: p for p in _CATALOG}


def list_providers() -> list[CatalogProvider]:
    return list(_CATALOG)


def get_provider(provider_id: str) -> CatalogProvider | None:
    return _BY_ID.get((provider_id or "").lower())


def models_for(provider_id: str) -> list[CatalogModel]:
    provider = get_provider(provider_id)
    if provider is None:
        return []
    return list(provider.models)


def is_known_provider(provider_id: str | None) -> bool:
    if not provider_id:
        return False
    return provider_id.lower() in _BY_ID


def is_known_model(provider_id: str | None, model_id: str | None) -> bool:
    if not provider_id or not model_id:
        return False
    provider = get_provider(provider_id)
    if provider is None:
        return False
    return any(m.id == model_id for m in provider.models)


def is_native_provider(provider_id: str | None) -> bool:
    if not provider_id:
        return False
    return provider_id.lower() in NATIVE_PROVIDERS


def is_vercel_gateway(provider_id: str | None) -> bool:
    return (provider_id or "").lower() == VERCEL_PROVIDER


def gateway_base_url(provider_id: str | None) -> str | None:
    """base_url to pass to an openai-compatible client for this provider, or
    None to let the SDK use its own default endpoint. An explicit
    LLM_GATEWAY_BASE_URL always wins, including over the Vercel default."""
    settings = get_llm_settings()
    provider = (provider_id or "").lower()
    if provider and provider not in OPENAI_COMPATIBLE_PROVIDERS:
        return None
    if settings.GATEWAY_BASE_URL:
        return settings.GATEWAY_BASE_URL
    if is_vercel_gateway(provider):
        return settings.VERCEL_BASE_URL or VERCEL_AI_GATEWAY_BASE_URL
    return None


def harness_defaults() -> tuple[str, str]:
    """Harness-wide default provider/model from env settings."""
    settings = get_llm_settings()
    return (
        (settings.PROVIDER or VERCEL_PROVIDER).lower(),
        settings.MODEL or "anthropic/claude-sonnet-4.5",
    )


def api_key_for(provider: str) -> str | None:
    """Resolve an API key for get_chat_model from LLMSettings and/or process env."""
    settings = get_llm_settings()
    field = PROVIDER_SETTINGS_KEY_FIELD.get(provider)
    if field:
        value = getattr(settings, field, None)
        if value:
            log.info(
                "api_key_resolved",
                provider=provider,
                source=f"settings.{field}",
                credential_configured=True,
            )
            return str(value)
    # Generic LLM_API_KEY when the requested provider matches the default.
    if settings.API_KEY and provider == (settings.PROVIDER or "").lower():
        log.info(
            "api_key_resolved",
            provider=provider,
            source="settings.API_KEY",
            credential_configured=True,
        )
        return settings.API_KEY
    env_name = PROVIDER_ENV_KEY.get(provider)
    if env_name:
        env_val = os.environ.get(env_name)
        if env_val:
            log.info(
                "api_key_resolved",
                provider=provider,
                source=f"env.{env_name}",
                credential_configured=True,
            )
            return env_val
    log.warning("api_key_missing", provider=provider, checked_env=env_name)
    return None


def provider_configured(provider_id: str) -> bool:
    """Whether credentials (or a local runtime) are available for this provider."""
    pid = (provider_id or "").lower()
    if pid == "ollama":
        return True
    if api_key_for(pid):
        return True
    # These two accept their dedicated key or the generic LLM_API_KEY
    # interchangeably, since each is a common choice for LLM_PROVIDER.
    if pid == VERCEL_PROVIDER:
        settings = get_llm_settings()
        return bool(settings.VERCEL_API_KEY or settings.API_KEY)
    if pid == "openai":
        settings = get_llm_settings()
        return bool(settings.OPENAI_API_KEY or settings.API_KEY)
    return False


def validate_llm_selection(
    provider: str | None,
    model: str | None,
    *,
    custom_model: bool = False,
) -> tuple[str | None, str | None]:
    """Normalize and validate. Raises ValueError on invalid known-provider model."""
    normalized_provider = (provider or "").strip().lower() or None
    normalized_model = (model or "").strip() or None

    if (
        normalized_provider
        and is_known_provider(normalized_provider)
        and normalized_model
        and not custom_model
        and not is_known_model(normalized_provider, normalized_model)
    ):
        raise ValueError(
            f"model {normalized_model!r} is not in the catalog for "
            f"{normalized_provider!r}; set custom_model=true to use it anyway"
        )
    return normalized_provider, normalized_model


def catalog_payload() -> dict[str, Any]:
    """JSON-serializable catalog for the API response builder."""
    default_provider, default_model = harness_defaults()
    return {
        "providers": [
            {
                "id": p.id,
                "label": p.label,
                "default_model": p.default_model,
                "configured": provider_configured(p.id),
                "models": [{"id": m.id, "label": m.label} for m in p.models],
            }
            for p in _CATALOG
        ],
        "defaults": {
            "provider": default_provider,
            "model": default_model,
        },
    }
