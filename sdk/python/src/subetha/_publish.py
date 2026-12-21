"""Publishing for ``Client``: messages, envelopes, files, estimates and acks."""

from __future__ import annotations

import json
import time
from typing import Any, Mapping, Sequence


from .protocol import (
    DeviceKey,
    encrypt_envelope,
    is_topic,
    parse_priority,
    sign_envelope,
    ulid,
    validate_envelope,
)
from ._wire import _header_safe, _normalize_route, _route_headers


class PublishMixin:
    """Part of ``Client`` (client.py); expects its ``_http``, ``_json`` and other members."""

    # -- publish --

    def publish(
        self,
        topic: str,
        message: str,
        title: str | None = None,
        priority: int | str | None = None,
        tags: Sequence[str] | None = None,
        route: str | Mapping[str, Any] | None = None,
        dry_run: bool = False,
        idempotency_key: str | None = None,
        sign_with: DeviceKey | None = None,
        *,
        id: str | None = None,
        click: str | None = None,
        icon: str | None = None,
        actions: Sequence[Mapping[str, Any]] | None = None,
        content_type: str | None = None,
        expires: int | None = None,
        hops: int | None = None,
        encrypt: bool | None = None,
        extra: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Publishes a message and returns the relay's JSON response (the stored envelope).

        Simple messages use ntfy headers (``POST /<topic>``). Signed/encrypted messages, messages
        with extension fields (``extra``), and titles/tags that can't travel in an HTTP header use
        the JSON form (``POST /``). ``route`` is a mode string or a dict with ``mode``,
        ``max_cost_usd_micros``, ``deny``, ``allow``, ``deadline_s``.
        """
        if not is_topic(topic):
            raise ValueError(f"invalid topic: {topic!r}")
        if not isinstance(message, str):
            raise TypeError("message must be a str")
        prio = parse_priority(priority)
        tag_list = [str(t) for t in tags] if tags else None
        r = _normalize_route(route)
        tk = self.topic_keys.get(topic)
        do_encrypt = (tk is not None) if encrypt is None else bool(encrypt)
        if do_encrypt and tk is None:
            raise ValueError(f"no E2EE topic key set for {topic}")

        headers: dict[str, str] = {}
        if dry_run:
            headers["X-Dry-Run"] = "1"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key

        header_ok = (title is None or _header_safe(title)) and all(_header_safe(t) and "," not in t for t in tag_list or [])
        if click is not None and not _header_safe(click):
            header_ok = False
        if icon is not None and not _header_safe(icon):
            header_ok = False

        if sign_with is None and not do_encrypt and not extra and not actions and header_ok:
            if title is not None:
                headers["X-Title"] = title
            if prio is not None:
                headers["X-Priority"] = str(prio)
            if tag_list:
                headers["X-Tags"] = ",".join(tag_list)
            if click is not None:
                headers["X-Click"] = click
            if icon is not None:
                headers["X-Icon"] = icon
            if content_type is not None:
                headers["X-Content-Type"] = content_type
            if expires is not None:
                headers["X-Expires"] = str(int(expires))
            if hops is not None:
                headers["X-Hops"] = str(int(hops))
            if id is not None:
                headers["X-Message-Id"] = id
            if r:
                headers.update(_route_headers(r))
            headers["Content-Type"] = "text/plain; charset=utf-8"
            resp = self._http.post(f"/{topic}", content=message.encode("utf-8"), headers=headers)
            return self._json(resp)

        env: dict[str, Any] = {}
        if extra:
            env.update(extra)
        env["topic"] = topic
        env["message"] = message
        if title is not None:
            env["title"] = title
        if prio is not None and prio != 3:
            env["priority"] = prio
        if tag_list:
            env["tags"] = tag_list
        if click is not None:
            env["click"] = click
        if icon is not None:
            env["icon"] = icon
        if actions is not None:
            env["actions"] = [dict(a) for a in actions]
        if content_type is not None:
            env["content_type"] = content_type
        if expires is not None:
            env["expires"] = int(expires)
        if hops is not None:
            env["hops"] = int(hops)
        if r:
            env["route"] = r
        if id is not None:
            env["id"] = id
        if do_encrypt or sign_with is not None:
            env.setdefault("id", ulid())
            env.setdefault("time", int(time.time()))
        if do_encrypt and tk is not None:
            kid, key = tk
            env = encrypt_envelope(env, key, kid)
        if sign_with is not None:
            env = sign_envelope(env, sign_with)
        problems = validate_envelope(env)
        if problems:
            raise ValueError("invalid envelope: " + "; ".join(problems))
        headers["Content-Type"] = "application/json"
        body = json.dumps(env, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        resp = self._http.post("/", content=body, headers=headers)
        return self._json(resp)

    def publish_envelope(self, env: Mapping[str, Any], *, idempotency_key: str | None = None) -> dict[str, Any]:
        """Publishes a pre-built envelope (e.g. forwarded from an edge link) without rewriting it."""
        payload = {k: v for k, v in env.items() if k != "event"}
        headers = {"Content-Type": "application/json"}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return self._json(self._http.post("/", content=body, headers=headers))

    def estimate(self, topic: str, message: str = "test", **kwargs: Any) -> dict[str, Any]:
        """Dry-run cost estimate and delivery plan for ``publish``."""
        kwargs["dry_run"] = True
        return self.publish(topic, message, **kwargs)

    def publish_file(
        self,
        topic: str,
        filename: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        message: str | None = None,
        title: str | None = None,
        priority: int | str | None = None,
        tags: Sequence[str] | None = None,
        click: str | None = None,
        icon: str | None = None,
        actions: Sequence[Mapping[str, Any]] | None = None,
        expires: int | None = None,
        markdown: bool = False,
        route: str | Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        """Uploads a file attachment to R2 and publishes a message referencing it (``PUT /<topic>``)."""
        if not is_topic(topic):
            raise ValueError(f"invalid topic: {topic!r}")
        headers: dict[str, str] = {"Content-Type": content_type, "X-Filename": filename}
        if message is not None:
            headers["X-Message"] = message
        if title is not None:
            headers["X-Title"] = title
        prio = parse_priority(priority)
        if prio is not None and prio != 3:
            headers["X-Priority"] = str(prio)
        if tags:
            headers["X-Tags"] = ",".join(str(t) for t in tags)
        if click is not None:
            headers["X-Click"] = click
        if icon is not None:
            headers["X-Icon"] = icon
        if actions is not None:
            headers["X-Actions"] = json.dumps([dict(a) for a in actions], separators=(",", ":"))
        if expires is not None:
            headers["X-Expires"] = str(int(expires))
        if markdown:
            headers["X-Markdown"] = "1"
        r = _normalize_route(route)
        if r:
            headers.update(_route_headers(r))
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if dry_run:
            headers["X-Dry-Run"] = "1"
        return self._json(self._http.put(f"/{topic}", content=data, headers=headers))

    def estimate_file(self, topic: str, filename: str, data: bytes, **kwargs: Any) -> dict[str, Any]:
        """Dry-run cost estimate for ``publish_file``."""
        return self.publish_file(topic, filename, data, dry_run=True, **kwargs)

    def ack(self, topic: str, message_id: str, via: str = "python") -> dict[str, Any]:
        """Acknowledges a received message so escalation stops (``POST /v1/ack``)."""
        return self._json(self._http.post("/v1/ack", json={"topic": topic, "id": message_id, "via": via}))
