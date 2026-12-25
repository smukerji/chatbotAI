"""Retry a failed model call on a fallback model (chatbotAI #125).

A Torri app turn runs on the model the bot's owner picked (any Vercel AI
Gateway model). When that model fails (an outage, a name the gateway no
longer serves), the customer should still get an answer, so the call is
retried on FALLBACK_MODEL through the gateway. LangChain's own
ModelFallbackMiddleware does the retry; this subclass only adds a log line
naming the domain (concierge-<bot id>) and the model that failed.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import structlog
from langchain.agents.middleware import ModelFallbackMiddleware

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from langchain.agents.middleware.types import ModelRequest, ModelResponse
    from langchain_core.language_models.chat_models import BaseChatModel

log = structlog.get_logger(__name__)

FALLBACK_MODEL = "openai/gpt-4o"
"""Gateway name of the model a failed app turn is retried on. The app keeps
the same value (src/agents/gateway-models.ts FALLBACK_MODEL). Not gpt-4.1: the
gateway's US region, which the team's access policy requires, doesn't serve it."""


def _model_name(model: Any) -> str:
    return str(getattr(model, "model_name", None) or getattr(model, "model", None) or model)


class LoggedModelFallback(ModelFallbackMiddleware):
    """ModelFallbackMiddleware that logs each failed call before the retry."""

    def __init__(self, fallback: BaseChatModel, *, domain: str) -> None:
        super().__init__(fallback)
        self._domain = domain

    def _log_failure(self, request: ModelRequest[Any], exc: Exception) -> None:
        fallback = any(request.model is m for m in self.models)
        log.warning(
            "model_fallback_failed" if fallback else "model_fallback",
            domain=self._domain,
            model=_model_name(request.model),
            fallback_model=_model_name(self.models[0]),
            error=f"{type(exc).__name__}: {str(exc)[:200]}",
        )

    def wrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], ModelResponse[Any]],
    ) -> Any:
        def logged(req: ModelRequest[Any]) -> ModelResponse[Any]:
            try:
                return handler(req)
            except Exception as exc:
                self._log_failure(req, exc)
                raise

        return super().wrap_model_call(request, logged)

    async def awrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], Awaitable[ModelResponse[Any]]],
    ) -> Any:
        async def logged(req: ModelRequest[Any]) -> ModelResponse[Any]:
            try:
                return await handler(req)
            except Exception as exc:
                self._log_failure(req, exc)
                raise

        return await super().awrap_model_call(request, logged)
