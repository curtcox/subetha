"""Abstract I/O ports for the Meshtastic gateway so bridge logic stays pure and testable."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any, Callable


@dataclass(frozen=True)
class MeshPacket:
    sender: str  # lowercase !a1b2c3d4
    text: str
    channel: int = 0
    packet_id: str | None = None
    is_dm: bool = False


MeshHandler = Callable[[MeshPacket], None]
RelayHandler = Callable[[dict[str, Any]], None]


class MeshPort(ABC):
    @abstractmethod
    def start(self) -> None: ...

    @abstractmethod
    def stop(self) -> None: ...

    @abstractmethod
    def set_handler(self, handler: MeshHandler) -> None: ...

    @abstractmethod
    def local_node_id(self) -> str | None: ...

    @abstractmethod
    def send(self, text: str, *, destination: str = "^all", channel: int = 0) -> None: ...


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
    def ack(self, topic: str, message_id: str, via: str = "meshtastic") -> None: ...
