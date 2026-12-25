"""In-memory fake ports for Meshtastic gateway tests."""

from __future__ import annotations

from typing import Any

from subetha_meshtastic.ports import MeshHandler, MeshPacket, MeshPort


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
