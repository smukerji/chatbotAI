"""The coordinator searches the knowledge base before answering a question."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from src.agents.search_first import SearchFirstMiddleware, needs_search_first


def test_first_call_of_a_question_turn_must_search() -> None:
    history = [HumanMessage("hi"), AIMessage("Hello! How can I help?")]
    assert needs_search_first([*history, HumanMessage("What ages is the program for?")])
    # the contact nudge comes after the customer's message as a system message
    assert needs_search_first([HumanMessage("幾錢一堂?"), SystemMessage("save contact details")])


def test_small_talk_and_later_calls_are_free() -> None:
    for text in ("hi", "Thanks so much!", "ok", "唔該晒", "多謝", "bye 👍"):
        assert not needs_search_first([HumanMessage(text)]), text
    called = AIMessage("", tool_calls=[{"name": "search_knowledge_base", "args": {}, "id": "t1"}])
    after_search = [HumanMessage("price?"), called, ToolMessage("HK$385", tool_call_id="t1")]
    assert not needs_search_first(after_search)
    assert not needs_search_first([])  # a resumed approval turn has no new message


class _Request(SimpleNamespace):
    def override(self, **changes: Any) -> _Request:
        return _Request(**{**self.__dict__, **changes})


def test_middleware_forces_the_search_tool_only_when_it_has_it() -> None:
    tool = SimpleNamespace(name="search_knowledge_base")
    seen: list[Any] = []
    middleware = SearchFirstMiddleware()

    question = _Request(tools=[tool], messages=[HumanMessage("When do you open?")], tool_choice=None)
    middleware.wrap_model_call(question, lambda r: seen.append(r.tool_choice))
    no_tool = _Request(tools=[], messages=[HumanMessage("When do you open?")], tool_choice=None)
    middleware.wrap_model_call(no_tool, lambda r: seen.append(r.tool_choice))
    greeting = _Request(tools=[tool], messages=[HumanMessage("hello")], tool_choice=None)
    middleware.wrap_model_call(greeting, lambda r: seen.append(r.tool_choice))

    assert seen == ["search_knowledge_base", None, None]


def test_concierge_coordinator_gets_the_check() -> None:
    from src.domains.generic_plugin import ConfigDomainPlugin

    plugin = ConfigDomainPlugin.__new__(ConfigDomainPlugin)
    plugin._definition = SimpleNamespace(tools=["search_knowledge_base", "knowledge_graph"])
    assert [type(m).__name__ for m in plugin.middleware()] == ["SearchFirstMiddleware"]
    plugin._definition = SimpleNamespace(tools=[])
    assert list(plugin.middleware()) == []
