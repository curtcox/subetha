"""Fake ports for bridge tests."""

from __future__ import annotations

import hashlib
from subetha_reticulum.ports import LxmfHandler, LxmfMessage, LxmfPort


def dest_hash(topic: str) -> str:
    return hashlib.sha256(topic.encode()).hexdigest()[:32]


class FakeLxmf(LxmfPort):
    def __init__(self) -> None:
        self.handler: LxmfHandler | None = None
        self.topics: dict[str, str] = {}
        self.sent: list[dict[str, str]] = []
        self.announced = 0
        self.started = False

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def set_handler(self, handler: LxmfHandler) -> None:
        self.handler = handler

    def register_topic(self, topic: str, display_name: str) -> str:
        self.topics[topic] = display_name
        return dest_hash(topic)

    def send(self, from_topic: str, to: str, content: str, title: str = "") -> None:
        self.sent.append({"from_topic": from_topic, "to": to, "content": content, "title": title})

    def announce(self, topic: str | None = None) -> None:
        self.announced += 1

    # test helpers

    def receive(self, topic: str, source: str, content: str, title: str = "", message_id: str | None = None) -> None:
        assert self.handler is not None
        self.handler(LxmfMessage(dest_hash(topic), source, content, title, message_id))

    def to(self, address: str) -> list[dict[str, str]]:
        return [m for m in self.sent if m["to"] == address]
