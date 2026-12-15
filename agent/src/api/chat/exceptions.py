"""Transport-neutral application errors for published chat turns."""

from __future__ import annotations

from typing import Any


class ChatTurnAwaitingApproval(RuntimeError):
    """The stored LangGraph turn must be resumed before another turn starts."""

    def __init__(
        self, message: str, *, action_requests: list[dict[str, Any]] | None = None
    ) -> None:
        super().__init__(message)
        self.action_requests = action_requests or []
