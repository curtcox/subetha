"""Wrapped topic keys for ``Client`` (spec §5.1): set, share, list, delete and load."""

from __future__ import annotations

from typing import Any, Sequence


from .protocol import DeviceKey, unwrap_topic_key, wrap_topic_key


class TopicKeysMixin:
    """Part of ``Client`` (client.py); expects its ``_http``, ``_json`` and other members."""

    # -- wrapped topic keys (spec §5.1) --

    def set_topic_key(self, topic: str, key_pair: tuple[str, bytes] | None) -> None:
        """Sets or clears the E2EE ``(kid, 32-byte key)`` used automatically for ``topic``."""
        if key_pair is None:
            self.topic_keys.pop(topic, None)
            return
        kid, key = key_pair
        if len(key) != 32:
            raise ValueError("topic key must be 32 bytes")
        self.topic_keys[topic] = (kid, key)

    def share_topic_key(self, topic: str, kid: str, key: bytes, device_ids: Sequence[str]) -> int:
        """Wraps ``key`` for each device and uploads the wrapped keys (``PUT /v1/keys``). Needs an
        admin token for a topic you own. Returns how many were stored."""
        wrapped = [wrap_topic_key(key, topic, kid, d) for d in device_ids]
        stored = 0
        for i in range(0, len(wrapped), 100):
            stored += int(self._json(self._http.put("/v1/keys", json={"keys": wrapped[i : i + 100]})).get("stored", 0))
        return stored

    def list_wrapped_keys(self, topic: str | None = None) -> list[dict[str, Any]]:
        """As a device, the wrapped keys addressed to it; as an admin, all of your topics'."""
        return list(self._json(self._http.get("/v1/keys", params={"topic": topic} if topic else None)).get("keys", []))

    def delete_wrapped_keys(self, topic: str, *, kid: str | None = None, device: str | None = None) -> int:
        """Deletes wrapped keys for a topic, optionally narrowed by ``kid`` and/or ``device``."""
        params: dict[str, str] = {"topic": topic}
        if kid is not None:
            params["kid"] = kid
        if device is not None:
            params["device"] = device
        return int(self._json(self._http.delete("/v1/keys", params=params)).get("deleted", 0))

    def load_topic_keys(self, topic: str | None = None, device_key: DeviceKey | None = None) -> dict[str, tuple[str, bytes]]:
        """Fetches and opens the wrapped keys addressed to this device, storing them in
        ``self.topic_keys`` for automatic E2EE on subsequent publish/poll/subscribe calls."""
        dk = device_key or self.device_key
        if dk is None:
            raise ValueError("load_topic_keys needs a device_key")
        best: dict[str, tuple[int, str, bytes]] = {}
        for w in self.list_wrapped_keys(topic):
            at = int(w.pop("created_at", 0))
            if w.get("to") != dk.device_id:
                continue
            key = unwrap_topic_key(w, dk)
            if key is not None and (w["topic"] not in best or at >= best[w["topic"]][0]):
                best[w["topic"]] = (at, w["kid"], key)
        loaded = {t: (kid, key) for t, (_, kid, key) in best.items()}
        self.topic_keys.update(loaded)
        return loaded
