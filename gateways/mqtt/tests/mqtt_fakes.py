"""In-memory fake ports for MQTT gateway tests."""

from __future__ import annotations

from typing import Any

from subetha.protocol import ulid
from subetha_mqtt.ports import MqttHandler, MqttMessage, MqttPort, RelayHandler, RelayPort


class FakeMqttPort(MqttPort):
    def __init__(self) -> None:
        self.started = False
        self.handler: MqttHandler | None = None
        self.subscriptions: list[tuple[str, int]] = []
        self.sent: list[MqttMessage] = []

    def start(self) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def set_handler(self, handler: MqttHandler) -> None:
        self.handler = handler

    def subscribe(self, mqtt_topic: str, qos: int = 1) -> None:
        self.subscriptions.append((mqtt_topic, qos))

    def publish(self, mqtt_topic: str, payload: bytes, *, qos: int = 1, retain: bool = False) -> None:
        self.sent.append(MqttMessage(topic=mqtt_topic, payload=payload, qos=qos, retain=retain))

    def inject(self, mqtt_topic: str, payload: bytes | str, qos: int = 1, retain: bool = False) -> None:
        assert self.handler is not None
        raw = payload.encode("utf-8") if isinstance(payload, str) else payload
        self.handler(MqttMessage(topic=mqtt_topic, payload=raw, qos=qos, retain=retain))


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

    def ack(self, topic: str, message_id: str, via: str = "mqtt") -> None:
        self.acks.append((topic, message_id, via))

    def emit(self, topic: str, msg: dict[str, Any]) -> None:
        self.handlers[topic](msg)
