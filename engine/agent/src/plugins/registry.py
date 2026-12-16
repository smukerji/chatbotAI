"""Name -> wrapper plugin lookup.

Mirrors ConnectorRegistry (src/connectors/registry.py) deliberately: same
register/resolve/names/unregister surface, same unknown-name error shape, same
module-level singleton. A wrapper is looked up by name for exactly the same
reason a connector is — so a domain's config can reference one by name without
knowing whether it came from YAML or the database.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

if TYPE_CHECKING:
    from src.plugins.schema import WrapperPluginDef

log = structlog.get_logger(__name__)


class UnknownPluginError(KeyError):
    def __init__(self, name: str, known: list[str]) -> None:
        super().__init__(f"unknown plugin {name!r}; registered: {known}")
        self.name = name
        self.known = known


class PluginRegistry:
    def __init__(self) -> None:
        self._plugins: dict[str, WrapperPluginDef] = {}

    def register(self, definition: WrapperPluginDef) -> WrapperPluginDef:
        if definition.name in self._plugins:
            log.warning("plugin_overwritten", name=definition.name)
        self._plugins[definition.name] = definition
        return definition

    def resolve(self, name: str) -> WrapperPluginDef:
        try:
            return self._plugins[name]
        except KeyError:
            raise UnknownPluginError(name, sorted(self._plugins)) from None

    def names(self) -> list[str]:
        return sorted(self._plugins)

    def unregister(self, name: str) -> None:
        self._plugins.pop(name, None)

    def referencing_connector(self, connector: str) -> list[str]:
        """Wrappers bound to `connector` — so deleting a connector can refuse
        while a wrapper still depends on it, the same protection domains
        already get."""
        return sorted(n for n, p in self._plugins.items() if p.connector == connector)


plugin_registry = PluginRegistry()
