"""Model-agnostic chat model factory — any provider by name, not hardcoded to
one SDK per provider.

init_chat_model (langchain-core) already knows how to construct a chat model
for ~20 providers (anthropic, openai, google_genai, groq, bedrock, mistralai,
deepseek, xai, ollama, ...) from a single "provider:model" string — no need to
hand-wire ChatOpenAI/ChatAnthropic/etc. per provider the way
apps/api/src/agents/llm.py does. For anything init_chat_model doesn't know
natively, this falls back to routing the same call through LiteLLM (also one
of init_chat_model's built-in providers, via langchain-litellm's ChatLiteLLM),
so an unfamiliar or newly-released model still works by name as long as
LiteLLM itself supports it.

The harness default is PROVIDER=vercel — Vercel AI Gateway. That is not one of
init_chat_model's providers; it is an openai-compatible endpoint, so it is
constructed with the openai client pointed at the gateway base URL, carrying
the gateway key and a "creator/model" slug (anthropic/claude-sonnet-4.5). One
credential fronts every vendor, and switching vendor is a model-name change.

"""

from __future__ import annotations

from functools import lru_cache
from typing import TYPE_CHECKING, Any

import httpx
import structlog

from src.core.config import get_llm_settings
from src.core.llm_catalog import (
    NATIVE_PROVIDERS,
    api_key_for,
    gateway_base_url,
    is_native_provider,
    is_vercel_gateway,
)

if TYPE_CHECKING:
    from langchain_core.language_models.chat_models import BaseChatModel

log = structlog.get_logger(__name__)

# Re-export for any callers that imported the private name.
_NATIVE_PROVIDERS = NATIVE_PROVIDERS

def get_chat_model(
    provider: str | None = None,
    model: str | None = None,
    *,
    temperature: float | None = 0.7,
    **kwargs: Any,
) -> BaseChatModel:
    """Build a chat model for any provider by name. Falls back to the
    LLM_PROVIDER/LLM_MODEL env defaults (Vercel AI Gateway by default) when
    provider/model aren't given, so a domain plugin can either take the
    harness-wide default or override per subagent (e.g. a cheaper model for a
    classifier step). temperature=None sends none, for models that reject it."""
    settings = get_llm_settings()
    resolved_provider = (provider or settings.PROVIDER).lower()
    resolved_model = model or settings.MODEL

    from langchain.chat_models import init_chat_model

    api_key = api_key_for(resolved_provider)
    call_kwargs: dict[str, Any] = {
        **({"temperature": temperature} if temperature is not None else {}),
        "timeout": 30.0,
        "max_retries": 2,
        **kwargs,
    }
    if api_key:
        call_kwargs["api_key"] = api_key

    # Gateway / proxy support: route openai-compatible calls through a
    # centralized URL (Vercel AI Gateway by default, or LiteLLM/custom proxy
    # via LLM_GATEWAY_BASE_URL). Returns None for providers that speak their
    # own wire protocol, so an openai-shaped URL never reaches ChatAnthropic.
    base_url = gateway_base_url(resolved_provider)
    if base_url and "base_url" not in call_kwargs:
        call_kwargs["base_url"] = base_url
        log.debug("chat_model_gateway", provider=resolved_provider, base_url=base_url)

    if is_vercel_gateway(resolved_provider):
        # The gateway *is* an openai-compatible endpoint, so it is driven by
        # the openai client — the model keeps its full "creator/model" gateway
        # slug (anthropic/claude-sonnet-4.5), which is the whole point: one key
        # and one endpoint, vendor chosen per call by the slug.
        log.debug("chat_model_vercel_gateway", model=resolved_model, base_url=base_url)
        model_string_arg = f"openai:{resolved_model}"
    elif is_native_provider(resolved_provider):
        log.debug("chat_model_native", provider=resolved_provider, model=resolved_model)
        model_string_arg = f"{resolved_provider}:{resolved_model}"
    else:
        log.info(
            "chat_model_litellm_fallback",
            provider=resolved_provider,
            model=resolved_model,
            reason="provider not in init_chat_model's native provider list",
        )
        model_string_arg = f"litellm:{resolved_provider}/{resolved_model}"

    # init_chat_model's return type is `BaseChatModel | _ConfigurableModel`; the
    # union-narrowing only happens via `configurable_fields`, which this call
    # never passes, so the result is always a concrete BaseChatModel here.
    result: BaseChatModel = init_chat_model(model_string_arg, **call_kwargs)
    return result


def model_string(provider: str | None = None, model: str | None = None) -> str:
    """The "provider:model" string form create_deep_agent's `model=` param
    also accepts directly, for callers that want the string rather than a
    constructed BaseChatModel instance.

    Note the string form carries no base_url or key — deepagents resolves it
    through its own init_chat_model call. For PROVIDER=vercel that means the
    openai client would hit api.openai.com rather than the gateway, so pass a
    get_chat_model() instance instead whenever gateway routing matters."""
    settings = get_llm_settings()
    resolved_provider = (provider or settings.PROVIDER).lower()
    resolved_model = model or settings.MODEL
    if is_vercel_gateway(resolved_provider):
        return f"openai:{resolved_model}"
    if is_native_provider(resolved_provider):
        return f"{resolved_provider}:{resolved_model}"
    return f"litellm:{resolved_provider}/{resolved_model}"


@lru_cache
def default_model_string() -> str:
    """Cached — the harness-wide default, resolved once from env settings."""
    return model_string()
