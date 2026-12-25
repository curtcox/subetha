"""Echo suppression: which relay messages a gateway has handled, and which peer its own came from."""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any

from ..protocol import Deduper


class RelaySeen:
    """Thread-safe; keeps the most recent ``capacity`` ids of each kind."""

    def __init__(self, capacity: int = 10_000) -> None:
        self._seen = Deduper(capacity)
        self._origins: OrderedDict[str, str] = OrderedDict()
        self._capacity = capacity
        self._lock = threading.Lock()

    def remember_origin(self, message_id: str, origin: str) -> None:
        """Call before publishing: the echo can beat the response."""
        with self._lock:
            self._origins[message_id.upper()] = origin
            while len(self._origins) > self._capacity:
                self._origins.popitem(last=False)

    def forget_origin(self, message_id: str) -> None:
        with self._lock:
            self._origins.pop(message_id.upper(), None)

    def accept(self, msg: dict[str, Any]) -> bool:
        """True the first time a message is seen, unless it has expired."""
        return self._seen.accept(msg)

    def has(self, message_id: str) -> bool:
        return self._seen.has(message_id)

    def origin(self, msg: dict[str, Any], field: str) -> str | None:
        """The peer the message came from: remembered from publishing it, else what another gateway
        (or this one, before a restart) wrote in its extension ``field``."""
        id_ = msg.get("id")
        if isinstance(id_, str):
            with self._lock:
                known = self._origins.get(id_.upper())
            if known is not None:
                return known
        written = msg.get(field)
        return written if isinstance(written, str) and written else None
