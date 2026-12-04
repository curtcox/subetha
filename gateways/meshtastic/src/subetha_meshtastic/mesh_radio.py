"""Real MeshPort backed by the `meshtastic` Python library (serial, TCP, or BLE)."""

from __future__ import annotations

import logging
from typing import Any

from .ports import MeshHandler, MeshPacket, MeshPort

log = logging.getLogger(__name__)


class RadioMeshPort(MeshPort):
    def __init__(self, interface: str = "serial", *, device: str | None = None, tcp_host: str | None = None) -> None:
        self.interface_kind = interface
        self.device = device
        self.tcp_host = tcp_host
        self._handler: MeshHandler | None = None
        self._iface: Any = None
        self._pub_listener: Any = None

    def set_handler(self, handler: MeshHandler) -> None:
        self._handler = handler

    def start(self) -> None:
        try:
            from pubsub import pub  # type: ignore[import-not-found]
            import meshtastic.serial_interface  # type: ignore[import-not-found]
            import meshtastic.tcp_interface  # type: ignore[import-not-found]
        except ImportError as e:
            raise RuntimeError("meshtastic and pypubsub are required: pip install 'subetha-meshtastic-gateway[radio]'") from e

        if self.interface_kind == "tcp":
            self._iface = meshtastic.tcp_interface.TCPInterface(hostname=self.tcp_host)
        elif self.interface_kind == "ble":
            import meshtastic.ble_interface  # type: ignore[import-not-found]

            self._iface = meshtastic.ble_interface.BLEInterface(address=self.device)
        else:
            self._iface = meshtastic.serial_interface.SerialInterface(devPath=self.device)

        def on_receive(packet: dict[str, Any], interface: Any = None) -> None:
            if self._handler is None:
                return
            decoded = packet.get("decoded") or {}
            text = decoded.get("text")
            sender = packet.get("fromId")
            if not isinstance(text, str) or not isinstance(sender, str):
                return
            channel = int(packet.get("channel") or 0)
            to_id = packet.get("toId")
            local = self.local_node_id()
            is_dm = bool(local and isinstance(to_id, str) and to_id.lower() == local.lower())
            pid = str(packet["id"]) if packet.get("id") is not None else None
            try:
                self._handler(MeshPacket(sender=sender.lower(), text=text, channel=channel, packet_id=pid, is_dm=is_dm))
            except Exception:  # noqa: BLE001
                log.exception("Meshtastic packet handler failed from %s", sender)

        self._pub_listener = on_receive
        pub.subscribe(on_receive, "meshtastic.receive.text")

    def stop(self) -> None:
        if self._pub_listener is not None:
            try:
                from pubsub import pub  # type: ignore[import-not-found]

                pub.unsubscribe(self._pub_listener, "meshtastic.receive.text")
            except Exception:  # noqa: BLE001
                pass
            self._pub_listener = None
        if self._iface is not None:
            try:
                self._iface.close()
            finally:
                self._iface = None

    def local_node_id(self) -> str | None:
        if self._iface is None:
            return None
        info = getattr(self._iface, "myInfo", None)
        num = getattr(info, "my_node_num", None)
        return f"!{int(num):08x}" if isinstance(num, int) else None

    def send(self, text: str, *, destination: str = "^all", channel: int = 0) -> None:
        if self._iface is None:
            raise RuntimeError("Meshtastic radio interface not started")
        self._iface.sendText(text, destinationId=destination, channelIndex=channel)
