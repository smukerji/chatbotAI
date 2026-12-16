import pytest


@pytest.fixture(autouse=True)
def _no_fact_review_model(monkeypatch):
    """Unit tests never call a real model to review customer facts: the rules decide.
    Tests that exercise the model path patch model_review themselves."""
    from src.services import fact_review

    async def rules_only(fact, existing):
        return None

    monkeypatch.setattr(fact_review, "model_review", rules_only)


@pytest.fixture(autouse=True)
def _no_summary_model(monkeypatch):
    """No real model calls for conversation summaries in unit tests."""
    from src.services import conversation_summary

    async def none(prompt):
        return None

    monkeypatch.setattr(conversation_summary, "_ask_model", none)
