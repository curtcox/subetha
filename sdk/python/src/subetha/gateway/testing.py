"""Stand-ins for testing a gateway without a relay."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import time
from typing import Any

from ..protocol import ulid
from .relay import RelayHandler, RelayPort


class FakeRelay(RelayPort):
    """Echoes every publish to subscribers synchronously, *before* publish returns, which is the
    worst case for echo suppression."""

    def __init__(self, echo: bool = True) -> None:
        self.echo = echo
        self.started = False
        self.published: list[dict[str, Any]] = []
        self.acked: list[tuple[str, str, str]] = []
        self.handlers: dict[str, RelayHandler] = {}
        self.since: dict[str, str | None] = {}
        #: Raised by publish and ack while set.
        self.fail_with: Exception | None = None

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def publish(self, topic, message, *, title=None, id=None, extra=None):
        if self.fail_with is not None:
            raise self.fail_with
        env = {"id": id or ulid(), "time": int(time.time()), "event": "message", "topic": topic, "message": message}
        if title is not None:
            env["title"] = title
        env.update(extra or {})
        self.published.append(env)
        if self.echo and topic in self.handlers:
            self.emit(dict(env))
        return env

    def subscribe(self, topic, handler, since=None):
        self.handlers[topic] = handler
        self.since[topic] = since

    def ack(self, topic, message_id, via):
        if self.fail_with is not None:
            raise self.fail_with
        self.acked.append((topic, message_id, via))

    def emit(self, msg: dict[str, Any]) -> None:
        """Delivers a message on its topic, as the relay would."""
        self.handlers[msg["topic"]](msg)


def sign_delivery(secret: str, body: bytes, t: int | None = None) -> str:
    """The X-SubEtha-Signature the relay sends."""
    t = int(time.time()) if t is None else t
    return f"t={t},v1=" + hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).hexdigest()


def post_delivery(port: int, payload: dict[str, Any], secret: str | None) -> int:
    """Pushes a delivery to a local gateway as the relay would (unsigned without a secret); the status."""
    body = json.dumps(payload).encode()
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        c.request("POST", "/deliver", body=body, headers={"X-SubEtha-Signature": sign_delivery(secret, body)} if secret else {})
        return c.getresponse().status
    finally:
        c.close()
