"""Keeps track of which DomainPlugins are installed, resolved by name.

The chat route (Phase 3+) resolves a domain from the request's `domain` field
and looks it up here rather than branching on domain name itself.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

if TYPE_CHECKING:
    from src.domains.base import DomainPlugin

log = structlog.get_logger(__name__)


class UnknownDomainError(KeyError):
    def __init__(self, name: str, known: list[str]) -> None:
        super().__init__(f"unknown domain {name!r}; registered: {known}")
        self.name = name
        self.known = known


class DomainNameCollisionError(ValueError):
    """A domain name is already registered and the caller didn't opt into
    replacing it. Distinguishes an accidental collision (two YAML files, or a
    YAML file and a DB row, sharing a name) from a legitimate re-registration
    (a DB-stored domain being updated, or a hot-reload of the same source)."""

    def __init__(self, name: str) -> None:
        super().__init__(f"domain {name!r} is already registered")
        self.name = name


class DomainRegistry:
    def __init__(self) -> None:
        self._plugins: dict[str, DomainPlugin] = {}

    def register(self, plugin: DomainPlugin, *, replace: bool = False) -> None:
        """Reject a name collision by default — see DomainNameCollisionError.
        Pass replace=True only when the caller is intentionally
        re-registering a domain it already owns (e.g. a DB row being
        updated), not when a second, unrelated source happens to use the
        same name."""
        if plugin.name in self._plugins and not replace:
            raise DomainNameCollisionError(plugin.name)
        self._plugins[plugin.name] = plugin

    def resolve(self, name: str) -> DomainPlugin:
        try:
            return self._plugins[name]
        except KeyError:
            raise UnknownDomainError(name, sorted(self._plugins)) from None

    def names(self) -> list[str]:
        return sorted(self._plugins)

    def unregister(self, name: str) -> None:
        self._plugins.pop(name, None)


domain_registry = DomainRegistry()
