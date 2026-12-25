"""What the relay's POST /deliver carries for an `mqtt` endpoint (served by subetha.gateway)."""

from __future__ import annotations

from typing import Any

from .bridge import is_valid_mqtt_topic


def parse_delivery(data: dict[str, Any]) -> tuple[str, dict[str, Any], int, bool]:
    """(mqtt_topic, message, qos, retain): Bridge.deliver_direct's arguments."""
    mqtt_topic, msg = data["mqtt_topic"], data["message"]
    qos, retain = data.get("qos", 1), data.get("retain", False)
    if not is_valid_mqtt_topic(mqtt_topic) or not isinstance(msg, dict):
        raise ValueError("bad payload")
    if qos not in (0, 1, 2) or not isinstance(retain, bool):
        raise ValueError("bad mqtt options")
    return mqtt_topic, msg, qos, retain
