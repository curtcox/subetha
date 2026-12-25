"""TOML configuration for the SubEtha Meshtastic / LoRa gateway."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from subetha.gateway import ConfigError, read_toml, relay_settings, topic_tables

from .bridge import TopicMapping, is_valid_node_id


@dataclass(frozen=True)
class GatewayConfig:
    relay_url: str
    token: str | None
    interface: str = "serial"  # "serial" | "tcp" | "ble"
    device: str | None = None
    tcp_host: str | None = None
    data_dir: Path = Path("./data")
    health_port: int | None = None
    health_host: str = "0.0.0.0"
    deliver_secret: str | None = None
    topics: list[TopicMapping] = field(default_factory=list)


def load_config(path: str | Path) -> GatewayConfig:
    raw = read_toml(path)

    interface = str(raw.get("interface", "serial")).lower()
    if interface not in ("serial", "tcp", "ble"):
        raise ConfigError(f"interface must be 'serial', 'tcp', or 'ble', got {interface!r}")
    device = raw.get("device") or os.environ.get("MESHTASTIC_DEVICE")
    tcp_host = raw.get("tcp_host") or os.environ.get("MESHTASTIC_TCP_HOST")
    if interface == "tcp" and not tcp_host:
        raise ConfigError("tcp_host (or MESHTASTIC_TCP_HOST) is required when interface = 'tcp'")

    topics: list[TopicMapping] = []
    for where, topic, entry in topic_tables(raw):
        channel = int(entry.get("channel", 0))
        if not (0 <= channel <= 7):
            raise ConfigError(f"{where}.channel must be 0..7")
        raw_allow = entry.get("allow", [])
        if not isinstance(raw_allow, list) or not all(is_valid_node_id(str(n)) for n in raw_allow):
            raise ConfigError(f"{where}.allow must contain Meshtastic node ids (!a1b2c3d4)")
        topics.append(
            TopicMapping(
                topic=topic,
                channel=channel,
                publish=bool(entry.get("publish", True)),
                deliver=bool(entry.get("deliver", True)),
                broadcast=bool(entry.get("broadcast", False)),
                allow=frozenset(str(n).lower() for n in raw_allow),
            )
        )

    common = relay_settings(raw)
    if not topics and not common["deliver_secret"]:
        raise ConfigError("configure at least one [[topics]] mapping or deliver_secret")

    return GatewayConfig(
        **common,
        interface=interface,
        device=str(device) if device else None,
        tcp_host=str(tcp_host) if tcp_host else None,
        data_dir=Path(str(raw.get("data_dir", "./data"))),
        topics=topics,
    )
