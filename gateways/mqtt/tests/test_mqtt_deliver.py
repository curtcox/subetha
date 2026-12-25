"""What the MQTT gateway does with POST /deliver (the server itself: sdk/python/tests/test_gateway.py)."""

from __future__ import annotations

from mqtt_fakes import FakeMqttPort
from subetha.gateway import serve_health
from subetha.gateway.testing import FakeRelay, post_delivery
from subetha.protocol import ulid
from subetha_mqtt import Bridge
from subetha_mqtt.delivery import parse_delivery


def test_delivery_is_published_with_its_options() -> None:
    mqtt = FakeMqttPort()
    bridge = Bridge(mqtt, FakeRelay(), [])
    bridge.start()
    srv = serve_health(0, bridge.status, "127.0.0.1", parse=parse_delivery, deliver=bridge.deliver_direct, deliver_secret="s")
    port = srv.server_address[1]
    try:
        ok = {"mqtt_topic": "home/bell", "qos": 2, "retain": True, "message": {"id": ulid(), "topic": "@a/b", "message": "ding"}}
        assert post_delivery(port, ok, "s") == 204
        assert len(mqtt.sent) == 1
        assert (mqtt.sent[0].topic, mqtt.sent[0].qos, mqtt.sent[0].retain) == ("home/bell", 2, True)

        assert post_delivery(port, {"mqtt_topic": "home/+/bad", "message": {}}, "s") == 400
        assert post_delivery(port, {**ok, "qos": 3}, "s") == 400
        assert post_delivery(port, {**ok, "retain": "yes"}, "s") == 400
        assert len(mqtt.sent) == 1
    finally:
        srv.shutdown()
        bridge.stop()
