"""Core Meshtastic/LoRa <-> SubEtha bridge logic. Pure: all I/O goes through MeshPort and RelayPort."""

from __future__ import annotations

import logging
import re
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from functools import partial
from typing import Any

from subetha import SubEthaError
from subetha.protocol import Deduper, is_ulid, ulid

from .ports import MeshPacket, MeshPort, RelayPort
from .store import SubscriberStore

log = logging.getLogger(__name__)

#: Safe UTF-8 byte ceiling for Meshtastic TEXT_MESSAGE_APP payloads over LoRa.
MAX_LORA_BYTES = 228
#: Extension field carrying the originating Meshtastic node id (`!a1b2c3d4`) for loop suppression.
MESHTASTIC_FROM = "meshtastic_from"

_NODE_ID_RE = re.compile(r"^![0-9a-f]{8}$", re.IGNORECASE)
_DEST_RE = re.compile(r"^(?:![0-9a-f]{8}|channel:[0-7])$", re.IGNORECASE)

HELP_SHORT = "Commands: /subscribe /unsubscribe /ack <id> /status /help (//text to escape)"


@dataclass(frozen=True)
class TopicMapping:
    topic: str
    channel: int = 0
    publish: bool = True
    deliver: bool = True
    #: When true, relay messages are also broadcast to `channel` (not just DM'd to /subscribe peers).
    broadcast: bool = False
    #: Lowercase `!a1b2c3d4` node ids allowed to interact with this topic (empty = anyone).
    allow: frozenset[str] = field(default_factory=frozenset)

    def allows(self, node_id: str) -> bool:
        return not self.allow or node_id.lower() in self.allow


def is_valid_node_id(s: str) -> bool:
    return isinstance(s, str) and bool(_NODE_ID_RE.match(s))


def is_valid_destination(s: str) -> bool:
    return isinstance(s, str) and bool(_DEST_RE.match(s))


def truncate_utf8(text: str, max_bytes: int = MAX_LORA_BYTES) -> str:
    """Truncates `text` so its UTF-8 encoding is at most `max_bytes` bytes without splitting codepoints."""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    ellipsis = "…".encode("utf-8")
    if max_bytes <= len(ellipsis):
        return encoded[:max_bytes].decode("utf-8", errors="ignore")
    cut = encoded[: max_bytes - len(ellipsis)]
    return cut.decode("utf-8", errors="ignore") + "…"


def format_for_meshtastic(msg: dict[str, Any], max_bytes: int = MAX_LORA_BYTES) -> str:
    title = str(msg.get("title") or "").strip()
    body = "[encrypted]" if msg.get("enc") else str(msg.get("message") or "").strip()
    text = f"{title}: {body}" if (title and body) else (title or body or "(empty)")
    click = msg.get("click")
    if isinstance(click, str) and click.startswith("https://"):
        candidate = f"{text} {click}"
        if len(candidate.encode("utf-8")) <= max_bytes:
            text = candidate
    return truncate_utf8(text, max_bytes)


class Bridge:
    """Bridges Meshtastic LoRa channels/nodes to SubEtha topics with loop suppression and dedupe."""

    def __init__(
        self,
        mesh: MeshPort,
        relay: RelayPort,
        mappings: list[TopicMapping],
        store: SubscriberStore | None = None,
        *,
        dedupe_capacity: int = 10_000,
    ) -> None:
        if len({m.topic for m in mappings}) != len(mappings):
            raise ValueError("duplicate SubEtha topic mapping")
        if len({m.channel for m in mappings}) != len(mappings):
            raise ValueError("duplicate Meshtastic channel mapping")
        self.mesh = mesh
        self.relay = relay
        self.mappings = {m.topic: m for m in mappings}
        self._by_channel = {m.channel: m for m in mappings}
        self.store = store if store is not None else SubscriberStore()
        self._relay_seen = Deduper(dedupe_capacity)
        self._packet_seen: OrderedDict[str, None] = OrderedDict()
        self._origins: OrderedDict[str, str] = OrderedDict()
        self._cap = dedupe_capacity
        self._lock = threading.Lock()
        self._started = False

    def start(self) -> None:
        if self._started:
            return
        self.mesh.set_handler(self.on_mesh)
        self.mesh.start()
        self.relay.start()
        for m in self.mappings.values():
            if m.deliver:
                self.relay.subscribe(m.topic, partial(self.on_relay, m.topic), since=self.store.cursor(m.topic))
            log.info("topic %s <-> Meshtastic ch %d", m.topic, m.channel)
        self._started = True

    def stop(self) -> None:
        self.relay.stop()
        self.mesh.stop()
        self._started = False

    def status(self) -> dict[str, Any]:
        return {
            "ok": self._started,
            "node_id": self.mesh.local_node_id(),
            "topics": {m.topic: f"channel:{m.channel}" for m in self.mappings.values()},
        }

    def deliver_direct(self, destination: str, message: dict[str, Any]) -> None:
        """Handles a relay-pushed delivery from POST /deliver (for `meshtastic` endpoints)."""
        if not self._started:
            raise RuntimeError("bridge not started")
        dest = destination.lower()
        if not is_valid_destination(dest):
            raise ValueError(f"invalid Meshtastic destination: {destination}")
        mid = message.get("id")
        if isinstance(mid, str):
            key = f"direct:{dest}:{mid.upper()}"
            with self._lock:
                if key in self._packet_seen:
                    return
                self._remember_packet(key)
        text = format_for_meshtastic(message)
        if dest.startswith("channel:"):
            ch = int(dest.split(":", 1)[1])
            self.mesh.send(text, destination="^all", channel=ch)
        else:
            self.mesh.send(text, destination=dest, channel=0)

    def _remember_packet(self, key: str) -> None:
        self._packet_seen[key] = None
        while len(self._packet_seen) > self._cap:
            self._packet_seen.popitem(last=False)

    # ---- SubEtha -> Meshtastic ----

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
        from_node = (origin or (str(msg.get(MESHTASTIC_FROM)) if msg.get(MESHTASTIC_FROM) else "")).lower()
        text = format_for_meshtastic(msg)
        if m.broadcast and not from_node:
            self.mesh.send(text, destination="^all", channel=m.channel)
        for sub_node in self.store.subscribers(topic):
            if sub_node == from_node:
                continue
            self.mesh.send(text, destination=sub_node, channel=m.channel)

    # ---- Meshtastic -> SubEtha ----

    def on_mesh(self, pkt: MeshPacket) -> None:
        sender = pkt.sender.lower()
        local = self.mesh.local_node_id()
        if local and sender == local.lower():
            return
        if pkt.packet_id:
            pkey = f"{sender}:{pkt.packet_id}"
            with self._lock:
                if pkey in self._packet_seen:
                    return
                self._remember_packet(pkey)

        m = self._by_channel.get(pkt.channel)
        if m is None:
            return
        if not m.allows(sender):
            return
        text = pkt.text.strip()
        if not text:
            return

        if text.startswith("/") and not text.startswith("//"):
            self._handle_command(m, sender, text)
            return
        if text.startswith("//"):
            text = text[1:]
        if not m.publish:
            return

        new_id = ulid()
        with self._lock:
            self._origins[new_id.upper()] = sender
            while len(self._origins) > self._cap:
                self._origins.popitem(last=False)
        try:
            self.relay.publish(m.topic, text, id=new_id, extra={MESHTASTIC_FROM: sender})
        except SubEthaError as e:
            log.error("Meshtastic -> relay publish failed for %s: %s", m.topic, e)

    def _handle_command(self, m: TopicMapping, sender: str, text: str) -> None:
        parts = text.split(None, 1)
        cmd = parts[0].lower()
        arg = parts[1].strip() if len(parts) > 1 else ""
        if cmd == "/subscribe":
            if not m.deliver:
                self.mesh.send("Delivery disabled on this topic", destination=sender, channel=m.channel)
                return
            added = self.store.add(m.topic, sender)
            self.mesh.send(
                truncate_utf8(f"Subscribed to {m.topic}" if added else f"Already subscribed to {m.topic}"),
                destination=sender,
                channel=m.channel,
            )
        elif cmd == "/unsubscribe":
            removed = self.store.remove(m.topic, sender)
            self.mesh.send(
                truncate_utf8(f"Unsubscribed from {m.topic}" if removed else f"Not subscribed to {m.topic}"),
                destination=sender,
                channel=m.channel,
            )
        elif cmd == "/ack":
            if not is_ulid(arg):
                self.mesh.send("Usage: /ack <message-id>", destination=sender, channel=m.channel)
                return
            try:
                self.relay.ack(m.topic, arg, via="meshtastic")
                self.mesh.send(truncate_utf8(f"Acked {arg}"), destination=sender, channel=m.channel)
            except SubEthaError as e:
                self.mesh.send(truncate_utf8(f"Ack failed: {e}"), destination=sender, channel=m.channel)
        elif cmd == "/status":
            sub = "subscribed" if self.store.is_subscribed(m.topic, sender) else "not subscribed"
            self.mesh.send(truncate_utf8(f"{m.topic}: {sub}"), destination=sender, channel=m.channel)
        elif cmd == "/help":
            self.mesh.send(HELP_SHORT, destination=sender, channel=m.channel)
        else:
            self.mesh.send("Unknown command. Send /help", destination=sender, channel=m.channel)
