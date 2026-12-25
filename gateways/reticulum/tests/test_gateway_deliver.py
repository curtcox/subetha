"""What the Reticulum gateway does with POST /deliver (the server itself: sdk/python/tests/test_gateway.py)."""

from fakes import FakeLxmf
from subetha.gateway import serve_health
from subetha.gateway.testing import FakeRelay, post_delivery
from subetha_reticulum import Bridge, TopicMapping
from subetha_reticulum.delivery import parse_delivery

PEER = "ab" * 16


def test_deliver_direct_dedupes_and_uses_topic_destination():
    lxmf, relay = FakeLxmf(), FakeRelay()
    bridge = Bridge(lxmf, relay, [TopicMapping(topic="@a/x"), TopicMapping(topic="@a/y")])
    msg = {"id": "01JD0000000000000000000001", "topic": "@a/y", "title": "T", "message": "hello"}
    bridge.deliver_direct(PEER, msg)
    bridge.deliver_direct(PEER, msg)
    assert len(lxmf.sent) == 1
    assert lxmf.sent[0]["from_topic"] == "@a/y"
    bridge.deliver_direct(PEER, {**msg, "id": "01JD0000000000000000000002", "topic": "@other/z"})
    assert lxmf.sent[1]["from_topic"] == "@a/x"


def test_delivery_reaches_an_address():
    lxmf = FakeLxmf()
    bridge = Bridge(lxmf, FakeRelay(), [TopicMapping(topic="@a/x")])
    server = serve_health(0, lambda: {"ok": True}, "127.0.0.1", parse=parse_delivery, deliver=bridge.deliver_direct, deliver_secret="s")
    port = server.server_address[1]
    try:
        msg = {"id": "01JD0000000000000000000003", "topic": "@a/x", "message": "hi"}
        assert post_delivery(port, {"destination": PEER, "message": msg}, "s") == 204
        assert lxmf.sent[0]["to"] == PEER
        assert post_delivery(port, {"destination": "nothex", "message": {}}, "s") == 400
        assert post_delivery(port, {"destination": "zz" * 16, "message": {}}, "s") == 400
    finally:
        server.shutdown()
