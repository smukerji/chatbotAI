"""Delete everything a store holds under one namespace.

`BaseStore` has `adelete(namespace, key)` and a paged `asearch`, but no "delete this
namespace". The DKL patient erase (issue #165) needs one for each per-patient namespace
(behavioural memory, a Thread's token vault), so it is written once here.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from langgraph.store.base import BaseStore

_PAGE = 100
_MAX_PAGES = 500
"""A namespace that is still not empty after this many pages was refilled as fast as it
was emptied, or `adelete` is not taking effect: either way the caller must not be told
the namespace is clear."""


async def delete_namespace(store: BaseStore, namespace: tuple[str, ...]) -> int:
    """Delete every item under `namespace` (and any namespace beneath it).

    Returns how many items were deleted; zero for a namespace that holds nothing.
    Idempotent. Always re-reads from the start rather than paging with an offset, because
    each page is deleted before the next is read. Raises `RuntimeError` when the
    namespace does not drain."""
    deleted = 0
    for _ in range(_MAX_PAGES):
        items = await store.asearch(namespace, limit=_PAGE)
        if not items:
            return deleted
        for item in items:
            await store.adelete(item.namespace, item.key)
        deleted += len(items)
    raise RuntimeError("store namespace did not drain")
