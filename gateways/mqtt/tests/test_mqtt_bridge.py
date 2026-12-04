"""Tests for the pure MQTT <-> SubEtha bridge."""

from __future__ import annotations

import json
from pathlib import Path

from subetha.protocol import ulid
from subetha_mqtt import Bridge, CursorStore, MQTT_FROM, TopicMapping

from mqtt_fakes import FakeMqttPort, FakeRelayPort


def test_bidirectional_bridge_and_echo_suppression() -> None:
    mqtt = FakeMqttPort()
    relay = FakeRelayPort()
    b = Bridge(
        mqtt,
        relay,
        [TopicMapping(topic="@alice/sensors", mqtt_topic="home/sensors/temp", ack_topic="home/sensors/ack", qos=2, retain=True)],
    )
    b.start()
    assert ("home/sensors/temp", 2) in mqtt.subscriptions
    assert ("home/sensors/ack", 2) in mqtt.subscriptions

    # SubEtha -> MQTT
    mid = ulid()
    relay.emit("@alice/sensors", {"id": mid, "topic": "@alice/sensors", "title": "Temp", "message": "21.5C"})
    assert len(mqtt.sent) == 1
    assert mqtt.sent[0].topic == "home/sensors/temp"
    assert mqtt.sent[0].qos == 2
    assert mqtt.sent[0].retain is True
    assert json.loads(mqtt.sent[0].payload)["message"] == "21.5C"

    # Duplicate relay message is deduped
    relay.emit("@alice/sensors", {"id": mid, "topic": "@alice/sensors", "message": "21.5C"})
    assert len(mqtt.sent) == 1

    # Echo of our own relay->MQTT JSON back from broker is ignored
    mqtt.inject("home/sensors/temp", mqtt.sent[0].payload)
    assert len(relay.published) == 0

    # Fresh MQTT message -> SubEtha (does NOT echo back to MQTT!)
    mqtt.inject("home/sensors/temp", "22.0C")
    assert len(relay.published) == 1
    assert relay.published[0]["message"] == "22.0C"
    assert relay.published[0][MQTT_FROM] == "home/sensors/temp"
    assert len(mqtt.sent) == 1

    # Ack topic acknowledges SubEtha message
    mqtt.inject("home/sensors/ack", f"/ack {mid}")
    assert relay.acks == [("@alice/sensors", mid, "mqtt")]

    # JSON ack also works
    mid2 = ulid()
    mqtt.inject("home/sensors/ack", json.dumps({"id": mid2}))
    assert relay.acks[-1] == ("@alice/sensors", mid2, "mqtt")

    b.stop()


def test_text_format_e2ee_and_cursor_persistence(tmp_path: Path) -> None:
    store = CursorStore(tmp_path / "state.json")
    mqtt = FakeMqttPort()
    relay = FakeRelayPort()
    b = Bridge(
        mqtt,
        relay,
        [TopicMapping(topic="@alice/door", mqtt_topic="home/door", payload_format="text")],
        store=store,
    )
    b.start()
    mid = ulid()
    relay.emit(
        "@alice/door",
        {"id": mid, "topic": "@alice/door", "title": "Front", "message": "ciphertext", "enc": {"alg": "xchacha20poly1305", "kid": "k1", "nonce": "n"}},
    )
    assert mqtt.sent[0].payload.decode() == "Front: [encrypted message]"
    b.stop()

    # Restart picks up saved cursor
    store2 = CursorStore(tmp_path / "state.json")
    relay2 = FakeRelayPort()
    b2 = Bridge(FakeMqttPort(), relay2, [TopicMapping(topic="@alice/door", mqtt_topic="home/door")], store=store2)
    b2.start()
    assert relay2.since["@alice/door"] == mid
    b2.stop()


def test_deliver_direct() -> None:
    mqtt = FakeMqttPort()
    relay = FakeRelayPort()
    b = Bridge(mqtt, relay, [])
    b.start()
    b.deliver_direct("custom/out", {"id": ulid(), "topic": "@alice/x", "message": "hi"}, qos=0, retain=True)
    assert len(mqtt.sent) == 1
    assert mqtt.sent[0].topic == "custom/out"
    assert mqtt.sent[0].qos == 0
    assert mqtt.sent[0].retain is True
    b.stop()


def test_chat_fields_pass_through() -> None:
    """A bot answering a slash command over MQTT: its `chat` header and content type reach the relay."""
    mqtt = FakeMqttPort()
    relay = FakeRelayPort()
    Bridge(mqtt, relay, [TopicMapping(topic="@acme/k_deploy", mqtt_topic="bots/deploy")]).start()
    target = ulid()
    answer = {
        "message": "Deploying **prod**",
        "content_type": "text/x-subetha-markdown",
        "chat": {"v": 1, "kind": "response", "target": target, "visibility": "in_channel"},
    }
    mqtt.inject("bots/deploy", json.dumps(answer))
    assert relay.published[0]["message"] == "Deploying **prod**"
    assert relay.published[0]["chat"] == answer["chat"]
    assert relay.published[0]["content_type"] == "text/x-subetha-markdown"
    # Plain payloads carry no chat fields.
    mqtt.inject("bots/deploy", "hello")
    assert "chat" not in relay.published[1] and "content_type" not in relay.published[1]
