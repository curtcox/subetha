"""Gateway state that survives a restart: the relay cursor (last message id) per topic, and who on
the other network subscribed. Thread-safe; kept as JSON when ``path`` is given, else in memory."""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any


class _JsonFile:
    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._lock = threading.Lock()

    def _read(self) -> dict[str, Any]:
        if self.path is None or not self.path.exists():
            return {}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _write(self, data: dict[str, Any]) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps({"version": 1, **data}, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.path)


class CursorStore(_JsonFile):
    """Cursors only."""

    def __init__(self, path: str | Path | None = None) -> None:
        super().__init__(path)
        self._cursors: dict[str, str] = {t: c for t, c in self._read().get("cursors", {}).items() if isinstance(c, str)}

    def cursor(self, topic: str) -> str | None:
        with self._lock:
            return self._cursors.get(topic)

    def set_cursor(self, topic: str, message_id: str) -> None:
        with self._lock:
            if self._cursors.get(topic) != message_id:
                self._cursors[topic] = message_id
                self._write({"cursors": self._cursors})


class SubscriberStore(_JsonFile):
    """Cursors, and each topic's subscribers by their address on the other network (kept in lower case)."""

    def __init__(self, path: str | Path | None = None) -> None:
        super().__init__(path)
        self._topics: dict[str, dict[str, Any]] = {
            topic: {"subscribers": sorted(set(t.get("subscribers", []))), "cursor": t.get("cursor")}
            for topic, t in self._read().get("topics", {}).items()
        }

    def _topic(self, topic: str) -> dict[str, Any]:
        return self._topics.setdefault(topic, {"subscribers": [], "cursor": None})

    def _save(self) -> None:
        self._write({"topics": self._topics})

    def subscribers(self, topic: str) -> list[str]:
        with self._lock:
            return list(self._topics.get(topic, {}).get("subscribers", []))

    def is_subscribed(self, topic: str, address: str) -> bool:
        return address.lower() in self.subscribers(topic)

    def add(self, topic: str, address: str) -> bool:
        """Returns False if already subscribed."""
        address = address.lower()
        with self._lock:
            subs = self._topic(topic)["subscribers"]
            if address in subs:
                return False
            subs.append(address)
            subs.sort()
            self._save()
            return True

    def remove(self, topic: str, address: str) -> bool:
        """Returns False if not subscribed."""
        address = address.lower()
        with self._lock:
            subs = self._topic(topic)["subscribers"]
            if address not in subs:
                return False
            subs.remove(address)
            self._save()
            return True

    def cursor(self, topic: str) -> str | None:
        with self._lock:
            return self._topics.get(topic, {}).get("cursor")

    def set_cursor(self, topic: str, message_id: str) -> None:
        with self._lock:
            t = self._topic(topic)
            if t["cursor"] != message_id:
                t["cursor"] = message_id
                self._save()
