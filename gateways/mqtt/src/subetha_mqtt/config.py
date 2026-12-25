"""TOML configuration for the SubEtha MQTT gateway."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from subetha.gateway import ConfigError, read_toml, relay_settings, topic_tables

from .bridge import TopicMapping, is_valid_mqtt_topic


@dataclass(frozen=True)
class GatewayConfig:
    relay_url: str
    token: str | None
    broker_host: str
    broker_port: int = 1883
    broker_tls: bool = False
    broker_username: str | None = None
    broker_password: str | None = None
    client_id: str = "subetha-mqtt-gateway"
    data_dir: Path = Path("./data")
    health_port: int | None = None
    health_host: str = "0.0.0.0"
    deliver_secret: str | None = None
    topics: list[TopicMapping] = field(default_factory=list)


def load_config(path: str | Path) -> GatewayConfig:
    raw = read_toml(path)

    broker_host = str(raw.get("broker_host") or os.environ.get("MQTT_BROKER_HOST") or "").strip()
    if not broker_host:
        raise ConfigError("broker_host (or MQTT_BROKER_HOST) is required")
    broker_port = int(raw.get("broker_port", 8883 if raw.get("broker_tls") else 1883))
    if not (1 <= broker_port <= 65535):
        raise ConfigError("broker_port must be 1..65535")
    broker_tls = bool(raw.get("broker_tls", False))
    broker_username = raw.get("broker_username") or os.environ.get(str(raw.get("broker_username_env", "MQTT_USERNAME")))
    broker_password = raw.get("broker_password") or os.environ.get(str(raw.get("broker_password_env", "MQTT_PASSWORD")))
    client_id = str(raw.get("client_id", "subetha-mqtt-gateway"))

    topics: list[TopicMapping] = []
    for where, topic, entry in topic_tables(raw):
        mqtt_topic = str(entry.get("mqtt_topic", ""))
        if not is_valid_mqtt_topic(mqtt_topic):
            raise ConfigError(f"{where}.mqtt_topic is not a valid MQTT topic: {mqtt_topic!r}")
        qos = int(entry.get("qos", 1))
        if qos not in (0, 1, 2):
            raise ConfigError(f"{where}.qos must be 0, 1, or 2")
        payload_format = str(entry.get("payload_format", "json"))
        if payload_format not in ("json", "text"):
            raise ConfigError(f"{where}.payload_format must be 'json' or 'text'")
        ack_topic = entry.get("ack_topic")
        if ack_topic is not None and not is_valid_mqtt_topic(str(ack_topic)):
            raise ConfigError(f"{where}.ack_topic is not a valid MQTT topic: {ack_topic!r}")
        topics.append(
            TopicMapping(
                topic=topic,
                mqtt_topic=mqtt_topic,
                publish=bool(entry.get("publish", True)),
                deliver=bool(entry.get("deliver", True)),
                qos=qos,
                retain=bool(entry.get("retain", False)),
                ack_topic=str(ack_topic) if ack_topic is not None else None,
                payload_format=payload_format,
            )
        )

    common = relay_settings(raw)
    if not topics and not common["deliver_secret"]:
        raise ConfigError("configure at least one [[topics]] mapping or deliver_secret")

    return GatewayConfig(
        **common,
        broker_host=broker_host,
        broker_port=broker_port,
        broker_tls=broker_tls,
        broker_username=broker_username,
        broker_password=broker_password,
        client_id=client_id,
        data_dir=Path(str(raw.get("data_dir", "./data"))),
        topics=topics,
    )
