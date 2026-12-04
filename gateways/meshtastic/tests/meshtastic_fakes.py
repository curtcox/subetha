"""In-memory fake ports for Meshtastic gateway tests."""

from __future__ import annotations

from typing import Any

from subetha.protocol import ulid
from subetha_meshtastic.ports import MeshHandler, MeshPacket, MeshPort, RelayHandler, RelayPort


class FakeMeshPort(MeshPort):
    def __init__(self, node_id: str = "!deadbeef") -> None:
        self._node_id = node_id
        self.started = False
        self.handler: MeshHandler | None = None
        self.sent: list[dict[str, Any]] = []

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def set_handler(self, handler: MeshHandler) -> None:
        self.handler = handler

    def local_node_id(self) -> str | None:
        return self._node_id

    def send(self, text: str, *, destination: str = "^all", channel: int = 0) -> None:
        self.sent.append({"text": text, "destination": destination, "channel": channel})

    def inject(self, sender: str, text: str, *, channel: int = 0, packet_id: str | None = None, is_dm: bool = False) -> None:
        assert self.handler is not None
        self.handler(MeshPacket(sender=sender, text=text, channel=channel, packet_id=packet_id, is_dm=is_dm))


class FakeRelayPort(RelayPort):
    def __init__(self) -> None:
        self.started = False
        self.published: list[dict[str, Any]] = []
        self.acks: list[tuple[str, str, str]] = []
        self.handlers: dict[str, RelayHandler] = {}
        self.since: dict[str, str | None] = {}

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def publish(
        self,
        topic: str,
        message: str,
        *,
        title: str | None = None,
        id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        env: dict[str, Any] = {"id": id or ulid(), "topic": topic, "message": message}
        if title:
            env["title"] = title
        if extra:
            env.update(extra)
        self.published.append(env)
        if topic in self.handlers:
            self.handlers[topic](env)
        return env

    def subscribe(self, topic: str, handler: RelayHandler, since: str | None = None) -> None:
        self.handlers[topic] = handler
        self.since[topic] = since

    def ack(self, topic: str, message_id: str, via: str = "meshtastic") -> None:
        self.acks.append((topic, message_id, via))

    def emit(self, topic: str, msg: dict[str, Any]) -> None:
        self.handlers[topic](msg)
