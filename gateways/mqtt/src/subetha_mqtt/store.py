"""Persistent gateway state: the relay cursor (last seen SubEtha message id) per topic."""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path


class CursorStore:
    """Thread-safe cursor persistence for resume-from-since on gateway restart."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path) if path is not None else None
        self._lock = threading.Lock()
        self._cursors: dict[str, str] = {}
        if self.path is not None and self.path.exists():
            data = json.loads(self.path.read_text(encoding="utf-8"))
            for topic, cur in data.get("cursors", {}).items():
                if isinstance(cur, str):
                    self._cursors[topic] = cur

    def _save(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps({"version": 1, "cursors": self._cursors}, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.path)

    def cursor(self, topic: str) -> str | None:
        with self._lock:
            return self._cursors.get(topic)

    def set_cursor(self, topic: str, message_id: str) -> None:
        with self._lock:
            if self._cursors.get(topic) != message_id:
                self._cursors[topic] = message_id
                self._save()
