"""In-memory fake ports for MQTT gateway tests."""

from __future__ import annotations

from subetha_mqtt.ports import MqttHandler, MqttMessage, MqttPort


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
