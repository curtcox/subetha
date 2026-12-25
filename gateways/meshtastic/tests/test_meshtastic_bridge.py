"""Tests for the pure Meshtastic/LoRa <-> SubEtha bridge."""

from __future__ import annotations

from pathlib import Path

from meshtastic_fakes import FakeMeshPort
from subetha.gateway import SubscriberStore
from subetha.gateway.testing import FakeRelay
from subetha.protocol import ulid
from subetha_meshtastic import (
    MAX_LORA_BYTES,
    MESHTASTIC_FROM,
    Bridge,
    TopicMapping,
    format_for_meshtastic,
    truncate_utf8,
)

ALICE = "!11223344"
BOB = "!55667788"


def test_utf8_byte_safe_truncation_and_formatting() -> None:
    # Multi-byte emoji string must never exceed MAX_LORA_BYTES and must decode cleanly.
    long_emoji = "🚨" * 100
    t = truncate_utf8(long_emoji, MAX_LORA_BYTES)
    assert len(t.encode("utf-8")) <= MAX_LORA_BYTES
    assert t.endswith("…")

    enc = format_for_meshtastic({"title": "Door", "message": "ct", "enc": {"alg": "xchacha20poly1305", "kid": "k", "nonce": "n"}})
    assert enc == "Door: [encrypted]"


def test_commands_subscribe_ack_and_echo_suppression(tmp_path: Path) -> None:
    store = SubscriberStore(tmp_path / "state.json")
    mesh = FakeMeshPort("!deadbeef")
    relay = FakeRelay()
    b = Bridge(
        mesh,
        relay,
        [TopicMapping(topic="@alice/trail", channel=0, allow=frozenset({ALICE, BOB}))],
        store=store,
    )
    b.start()

    # Local radio packets are ignored
    mesh.inject("!deadbeef", "self echo")
    assert len(relay.published) == 0

    # Non-allowlisted node is ignored
    mesh.inject("!99999999", "intruder")
    assert len(relay.published) == 0

    # Alice and Bob subscribe
    mesh.inject(ALICE, "/subscribe")
    mesh.inject(BOB, "/subscribe")
    assert store.subscribers("@alice/trail") == [ALICE, BOB]
    mesh.sent.clear()

    # Alice sends text -> published to SubEtha and forwarded ONLY to Bob (not echoed to Alice)
    mesh.inject(ALICE, "At summit", packet_id="pkt1")
    assert len(relay.published) == 1
    assert relay.published[0]["message"] == "At summit"
    assert relay.published[0][MESHTASTIC_FROM] == ALICE
    assert [m["destination"] for m in mesh.sent] == [BOB]

    # Duplicate packet_id is dropped
    mesh.inject(ALICE, "At summit", packet_id="pkt1")
    assert len(relay.published) == 1

    # Escaped slash publishes literal slash
    mesh.inject(ALICE, "//help me", packet_id="pkt2")
    assert relay.published[-1]["message"] == "/help me"

    # Ack command calls relay.ack
    mid = ulid()
    mesh.sent.clear()
    mesh.inject(BOB, f"/ack {mid}")
    assert relay.acked == [("@alice/trail", mid, "meshtastic")]
    assert "Acked" in mesh.sent[-1]["text"]

    # Unsubscribe removes Bob
    mesh.inject(BOB, "/unsubscribe")
    assert not store.is_subscribed("@alice/trail", BOB)

    b.stop()


def test_broadcast_and_direct_deliver() -> None:
    mesh = FakeMeshPort()
    relay = FakeRelay()
    b = Bridge(mesh, relay, [TopicMapping(topic="@alice/wx", channel=2, broadcast=True)])
    b.start()

    relay.emit({"id": ulid(), "topic": "@alice/wx", "title": "Storm", "message": "Take cover"})
    assert mesh.sent == [{"text": "Storm: Take cover", "destination": "^all", "channel": 2}]

    mesh.sent.clear()
    mid = ulid()
    b.deliver_direct(ALICE, {"id": mid, "topic": "@alice/wx", "message": "Direct alert"})
    b.deliver_direct(ALICE, {"id": mid, "topic": "@alice/wx", "message": "Direct alert"})  # deduped
    b.deliver_direct("channel:3", {"id": ulid(), "topic": "@alice/wx", "message": "Channel 3 alert"})
    assert mesh.sent == [
        {"text": "Direct alert", "destination": ALICE, "channel": 0},
        {"text": "Channel 3 alert", "destination": "^all", "channel": 3},
    ]
    b.stop()
