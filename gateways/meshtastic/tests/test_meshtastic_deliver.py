"""What the Meshtastic gateway does with POST /deliver (the server itself: sdk/python/tests/test_gateway.py)."""

from __future__ import annotations

from meshtastic_fakes import FakeMeshPort
from subetha.gateway import serve_health
from subetha.gateway.testing import FakeRelay, post_delivery
from subetha.protocol import ulid
from subetha_meshtastic import Bridge
from subetha_meshtastic.delivery import parse_delivery


def test_delivery_reaches_a_node_or_a_channel() -> None:
    mesh = FakeMeshPort("!cafe1234")
    bridge = Bridge(mesh, FakeRelay(), [])
    bridge.start()
    assert bridge.status()["node_id"] == "!cafe1234"
    srv = serve_health(0, bridge.status, "127.0.0.1", parse=parse_delivery, deliver=bridge.deliver_direct, deliver_secret="s")
    port = srv.server_address[1]
    try:
        dm = {"destination": "!A1B2C3D4", "message": {"id": ulid(), "topic": "@a/b", "title": "SOS", "message": "Help"}}
        assert post_delivery(port, dm, "s") == 204
        assert mesh.sent[0] == {"text": "SOS: Help", "destination": "!a1b2c3d4", "channel": 0}
        assert post_delivery(port, dm, "s") == 204  # the relay retried: sent once
        assert len(mesh.sent) == 1

        ch = {"destination": "channel:4", "message": {"id": ulid(), "topic": "@a/b", "message": "All clear"}}
        assert post_delivery(port, ch, "s") == 204
        assert mesh.sent[1] == {"text": "All clear", "destination": "^all", "channel": 4}

        assert post_delivery(port, {"destination": "channel:9", "message": {}}, "s") == 400
    finally:
        srv.shutdown()
        bridge.stop()
