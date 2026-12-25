"""Abstract I/O ports for the MQTT gateway so the bridge logic stays pure and testable."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class MqttMessage:
    topic: str
    payload: bytes
    qos: int = 1
    retain: bool = False


MqttHandler = Callable[[MqttMessage], None]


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
