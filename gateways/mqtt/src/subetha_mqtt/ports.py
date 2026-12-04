"""Abstract I/O ports for the MQTT gateway so the bridge logic stays pure and testable."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Callable


@dataclass(frozen=True)
class MqttMessage:
    topic: str
    payload: bytes
    qos: int = 1
    retain: bool = False


MqttHandler = Callable[[MqttMessage], None]
RelayHandler = Callable[[dict[str, Any]], None]


class MqttPort(ABC):
    @abstractmethod
    def start(self) -> None: ...

    @abstractmethod
    def stop(self) -> None: ...

    @abstractmethod
    def set_handler(self, handler: MqttHandler) -> None: ...

    @abstractmethod
    def subscribe(self, mqtt_topic: str, qos: int = 1) -> None: ...

    @abstractmethod
    def publish(self, mqtt_topic: str, payload: bytes, *, qos: int = 1, retain: bool = False) -> None: ...


class RelayPort(ABC):
    @abstractmethod
    def start(self) -> None: ...

    @abstractmethod
    def stop(self) -> None: ...

    @abstractmethod
    def publish(
        self,
        topic: str,
        message: str,
        *,
        title: str | None = None,
        id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...

    @abstractmethod
    def subscribe(self, topic: str, handler: RelayHandler, since: str | None = None) -> None: ...

    @abstractmethod
    def ack(self, topic: str, message_id: str, via: str = "mqtt") -> None: ...
