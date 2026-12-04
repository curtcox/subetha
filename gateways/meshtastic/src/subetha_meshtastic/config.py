"""TOML configuration for the SubEtha Meshtastic / LoRa gateway."""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from subetha.protocol import is_topic

from .bridge import TopicMapping, is_valid_node_id


class ConfigError(ValueError):
    pass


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
    p = Path(path)
    try:
        raw = tomllib.loads(p.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as e:
        raise ConfigError(f"could not read config {p}: {e}") from e

    relay_url = str(raw.get("relay_url", "https://subetha.us")).rstrip("/")
    token_env = raw.get("token_env", "SUBETHA_TOKEN")
    token = raw.get("token") or (os.environ.get(str(token_env)) if token_env else None)

    interface = str(raw.get("interface", "serial")).lower()
    if interface not in ("serial", "tcp", "ble"):
        raise ConfigError(f"interface must be 'serial', 'tcp', or 'ble', got {interface!r}")
    device = raw.get("device") or os.environ.get("MESHTASTIC_DEVICE")
    tcp_host = raw.get("tcp_host") or os.environ.get("MESHTASTIC_TCP_HOST")
    if interface == "tcp" and not tcp_host:
        raise ConfigError("tcp_host (or MESHTASTIC_TCP_HOST) is required when interface = 'tcp'")

    data_dir = Path(str(raw.get("data_dir", "./data")))
    health_port = int(raw["health_port"]) if raw.get("health_port") is not None else None
    health_host = str(raw.get("health_host", "0.0.0.0"))
    deliver_secret = raw.get("deliver_secret") or os.environ.get(str(raw.get("deliver_secret_env", "SUBETHA_DELIVER_SECRET")))

    topics: list[TopicMapping] = []
    for i, entry in enumerate(raw.get("topics", [])):
        if not isinstance(entry, dict):
            raise ConfigError(f"topics[{i}] must be a table")
        topic = str(entry.get("topic", ""))
        if not is_topic(topic):
            raise ConfigError(f"topics[{i}].topic is not a valid SubEtha topic: {topic!r}")
        channel = int(entry.get("channel", 0))
        if not (0 <= channel <= 7):
            raise ConfigError(f"topics[{i}].channel must be 0..7")
        raw_allow = entry.get("allow", [])
        if not isinstance(raw_allow, list) or not all(is_valid_node_id(str(n)) for n in raw_allow):
            raise ConfigError(f"topics[{i}].allow must contain Meshtastic node ids (!a1b2c3d4)")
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

    if not topics and not deliver_secret:
        raise ConfigError("configure at least one [[topics]] mapping or deliver_secret")

    return GatewayConfig(
        relay_url=relay_url,
        token=token,
        interface=interface,
        device=str(device) if device else None,
        tcp_host=str(tcp_host) if tcp_host else None,
        data_dir=data_dir,
        health_port=health_port,
        health_host=health_host,
        deliver_secret=deliver_secret,
        topics=topics,
    )
