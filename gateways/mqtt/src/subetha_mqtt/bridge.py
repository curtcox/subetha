"""Core MQTT <-> SubEtha bridge logic. Pure: all I/O goes through MqttPort and RelayPort."""

from __future__ import annotations

import json
import logging
import re
import threading
from collections import OrderedDict
from dataclasses import dataclass
from functools import partial
from typing import Any

from subetha import SubEthaError
from subetha.protocol import Deduper, is_ulid, ulid

from .ports import MqttMessage, MqttPort, RelayPort
from .store import CursorStore

log = logging.getLogger(__name__)

#: Extension field marking a SubEtha message that originated on an MQTT topic (loop suppression).
MQTT_FROM = "mqtt_from"
_ACK_RE = re.compile(r"^(?:/?ack\s+)?([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26})$")


@dataclass(frozen=True)
class TopicMapping:
    topic: str
    mqtt_topic: str
    publish: bool = True
    deliver: bool = True
    qos: int = 1
    retain: bool = False
    ack_topic: str | None = None
    payload_format: str = "json"  # "json" | "text"


def is_valid_mqtt_topic(topic: str) -> bool:
    if not isinstance(topic, str) or not topic or topic != topic.strip():
        return False
    if len(topic.encode("utf-8")) > 256:
        return False
    if any(c in topic for c in ("#", "+", "\x00")) or any(ord(c) < 32 or ord(c) == 127 for c in topic):
        return False
    return True


def format_mqtt_payload(msg: dict[str, Any], payload_format: str = "json") -> bytes:
    if payload_format == "text":
        title = msg.get("title")
        body = "[encrypted message]" if msg.get("enc") else str(msg.get("message") or "")
        parts = [f"{title}: {body}" if title else body]
        if msg.get("click"):
            parts.append(str(msg["click"]))
        return "\n".join(p for p in parts if p).encode("utf-8")
    return json.dumps(msg, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _chat_fields(parsed: dict[str, Any]) -> dict[str, Any]:
    """SubEtha Chat fields a JSON payload may carry through (spec/chat.md): its `chat` header
    (e.g. a bot's `response` to a slash command) and `content_type`. The relay checks both."""
    out: dict[str, Any] = {}
    if isinstance(parsed.get("chat"), dict):
        out["chat"] = parsed["chat"]
    if isinstance(parsed.get("content_type"), str):
        out["content_type"] = parsed["content_type"]
    return out


class Bridge:
    """Bridges MQTT broker topics and SubEtha topics with loop suppression and deduplication."""

    def __init__(
        self,
        mqtt: MqttPort,
        relay: RelayPort,
        mappings: list[TopicMapping],
        store: CursorStore | None = None,
        *,
        dedupe_capacity: int = 10_000,
    ) -> None:
        if len({m.topic for m in mappings}) != len(mappings):
            raise ValueError("duplicate SubEtha topic mapping")
        if len({m.mqtt_topic for m in mappings}) != len(mappings):
            raise ValueError("duplicate MQTT topic mapping")
        self.mqtt = mqtt
        self.relay = relay
        self.mappings = {m.topic: m for m in mappings}
        self._by_mqtt = {m.mqtt_topic: m for m in mappings}
        self._by_ack = {m.ack_topic: m for m in mappings if m.ack_topic}
        self.store = store if store is not None else CursorStore()
        self._relay_seen = Deduper(dedupe_capacity)
        self._origins: OrderedDict[str, str] = OrderedDict()
        self._origins_cap = dedupe_capacity
        self._lock = threading.Lock()
        self._started = False

    def start(self) -> None:
        if self._started:
            return
        self.mqtt.set_handler(self.on_mqtt)
        self.mqtt.start()
        self.relay.start()
        for m in self.mappings.values():
            if m.publish:
                self.mqtt.subscribe(m.mqtt_topic, qos=m.qos)
            if m.ack_topic:
                self.mqtt.subscribe(m.ack_topic, qos=m.qos)
            if m.deliver:
                self.relay.subscribe(m.topic, partial(self.on_relay, m.topic), since=self.store.cursor(m.topic))
            log.info("topic %s <-> MQTT %s", m.topic, m.mqtt_topic)
        self._started = True

    def stop(self) -> None:
        self.relay.stop()
        self.mqtt.stop()
        self._started = False

    def status(self) -> dict[str, Any]:
        return {
            "ok": self._started,
            "topics": {m.topic: m.mqtt_topic for m in self.mappings.values()},
        }

    def deliver_direct(
        self,
        mqtt_topic: str,
        message: dict[str, Any],
        *,
        qos: int = 1,
        retain: bool = False,
        payload_format: str = "json",
    ) -> None:
        """Handles a relay-pushed delivery from POST /deliver (for `mqtt` endpoints)."""
        if not self._started:
            raise RuntimeError("bridge not started")
        if not is_valid_mqtt_topic(mqtt_topic):
            raise ValueError("invalid mqtt_topic")
        payload = format_mqtt_payload(message, payload_format)
        self.mqtt.publish(mqtt_topic, payload, qos=qos, retain=retain)

    # ---- SubEtha -> MQTT ----

    def on_relay(self, topic: str, msg: dict[str, Any]) -> None:
        m = self.mappings.get(topic)
        if m is None or not m.deliver:
            return
        mid = msg.get("id")
        if isinstance(mid, str):
            self.store.set_cursor(topic, mid)
        with self._lock:
            if not self._relay_seen.accept(msg):
                return
            origin = self._origins.get(mid.upper()) if isinstance(mid, str) else None
        if origin == m.mqtt_topic or msg.get(MQTT_FROM) == m.mqtt_topic:
            return
        payload = format_mqtt_payload(msg, m.payload_format)
        self.mqtt.publish(m.mqtt_topic, payload, qos=m.qos, retain=m.retain)

    # ---- MQTT -> SubEtha ----

    def on_mqtt(self, incoming: MqttMessage) -> None:
        ack_map = self._by_ack.get(incoming.topic)
        if ack_map is not None:
            self._handle_ack(ack_map, incoming.payload)
            return
        m = self._by_mqtt.get(incoming.topic)
        if m is None or not m.publish:
            return
        try:
            text = incoming.payload.decode("utf-8").strip()
        except UnicodeDecodeError:
            log.warning("dropping non-UTF-8 MQTT payload on %s", incoming.topic)
            return
        if not text:
            return
        title: str | None = None
        body = text
        passthrough: dict[str, Any] = {}
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, dict):
            # Ignore echoes of our own relay->MQTT JSON envelopes.
            mid = parsed.get("id")
            if isinstance(mid, str) and is_ulid(mid):
                with self._lock:
                    if self._relay_seen.has(mid):
                        return
            if parsed.get("topic") == m.topic and isinstance(parsed.get("message"), str):
                body = parsed["message"]
                if isinstance(parsed.get("title"), str):
                    title = parsed["title"]
            elif isinstance(parsed.get("message"), str):
                body = parsed["message"]
                if isinstance(parsed.get("title"), str):
                    title = parsed["title"]
            if isinstance(parsed.get("message"), str):
                passthrough = _chat_fields(parsed)
        new_id = ulid()
        with self._lock:
            self._origins[new_id.upper()] = m.mqtt_topic
            while len(self._origins) > self._origins_cap:
                self._origins.popitem(last=False)
        try:
            self.relay.publish(
                m.topic,
                body[:4096],
                title=title[:256] if title else None,
                id=new_id,
                extra={**passthrough, MQTT_FROM: m.mqtt_topic},
            )
        except SubEthaError as e:
            log.error("MQTT -> relay publish failed for %s: %s", m.topic, e)

    def _handle_ack(self, m: TopicMapping, payload: bytes) -> None:
        try:
            text = payload.decode("utf-8").strip()
        except UnicodeDecodeError:
            return
        mid: str | None = None
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict) and isinstance(parsed.get("id"), str) and is_ulid(parsed["id"]):
                mid = parsed["id"]
        except json.JSONDecodeError:
            pass
        if mid is None:
            match = _ACK_RE.match(text)
            if match:
                mid = match.group(1)
        if not mid:
            return
        try:
            self.relay.ack(m.topic, mid, via="mqtt")
        except SubEthaError as e:
            log.warning("MQTT ack failed for %s/%s: %s", m.topic, mid, e)
