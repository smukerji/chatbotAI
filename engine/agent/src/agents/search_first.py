"""Make the coordinator search the business's knowledge before it answers.

The concierge coordinator is told to call search_knowledge_base before every
business reply, but it sometimes answers from its own instructions instead:
asked the ages of a program, it replied "10 and above" from the prompt in 3 s
and left out the upper age that only the knowledge base held.

A check after the model has answered would come too late, since the draft has
already been streamed to the customer. So this runs before the model: on the
coordinator's first model call of a turn, unless the customer only greeted,
thanked or acknowledged, the call must use the search tool. The model still
writes the search query itself, and every later call in the turn is free.
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from typing import Any

import structlog
from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage

log = structlog.get_logger(__name__)

SEARCH_TOOL = "search_knowledge_base"

# Whole messages that need no lookup. Anything not matched is searched first:
# small talk in a language missing here costs one extra search, nothing more.
_SMALL_TALK = re.compile(
    r"^\s*(?:"
    r"hi|hii+|hey|hello|hallo|yo|good (?:morning|afternoon|evening|night)|"
    r"thanks?(?: you)?(?: (?:so|very) much)?|thank u|thx|ty|cheers|"
    r"ok(?:ay)?|okie|k|cool|great|nice|perfect|awesome|got it|noted|sure|yes|yeah|yep|no|nope|"
    r"bye|goodbye|see you|see ya|"
    r"你好|您好|哈囉|早晨|早安|午安|晚安|唔該(?:晒)?|多謝(?:晒)?|謝謝|谢谢|好(?:的|呀|啊)?|明白|知道|拜拜|再見|再见"
    r")[\s!.,~。！，…😊🙏👍]*$",
    re.IGNORECASE,
)


def _text(message: BaseMessage) -> str:
    content = message.content
    if isinstance(content, str):
        return content
    return " ".join(
        str(block.get("text", "")) for block in content if isinstance(block, dict)
    )


def needs_search_first(messages: list[BaseMessage]) -> bool:
    """True on the turn's first model call when the customer asked something.

    A turn starts at its customer message; once the model has answered or
    called a tool in it, the model is no longer the first call. A resumed
    turn (an approval decision) has no new customer message, so it is free."""
    for message in reversed(messages):
        if isinstance(message, AIMessage):
            return False
        if isinstance(message, HumanMessage):
            text = _text(message).strip()
            return bool(text) and not _SMALL_TALK.match(text)
    return False


class SearchFirstMiddleware(AgentMiddleware[Any, Any, Any]):
    """Require a knowledge search on the coordinator's first model call of a turn."""

    def _forced(self, request: ModelRequest) -> ModelRequest | None:
        names = {getattr(tool, "name", None) for tool in request.tools or []}
        if SEARCH_TOOL not in names or not needs_search_first(list(request.messages)):
            return None
        log.info("search_first_forced")
        return request.override(tool_choice=SEARCH_TOOL)

    def wrap_model_call(
        self, request: ModelRequest, handler: Callable[[ModelRequest], ModelResponse]
    ) -> ModelResponse:
        return handler(self._forced(request) or request)

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        return await handler(self._forced(request) or request)
