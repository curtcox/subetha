"""Tests for GET /health and HMAC-signed POST /deliver on the MQTT gateway."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import time

from mqtt_fakes import FakeMqttPort, FakeRelayPort
from subetha.protocol import ulid
from subetha_mqtt import Bridge
from subetha_mqtt.health import serve_health, verify_signature


def sign(secret: str, body: bytes, t: int | None = None) -> str:
    ts = int(time.time()) if t is None else t
    sig = hmac.new(secret.encode(), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


def test_verify_signature() -> None:
    body = b'{"mqtt_topic":"a/b","message":{}}'
    hdr = sign("sec", body, t=1000)
    assert verify_signature("sec", body, hdr, now=1050)
    assert not verify_signature("sec", body, hdr, now=2000)
    assert not verify_signature("wrong", body, hdr, now=1050)


def test_health_and_deliver_http() -> None:
    mqtt = FakeMqttPort()
    relay = FakeRelayPort()
    bridge = Bridge(mqtt, relay, [])
    bridge.start()
    secret = "mqtt-deliver-secret"
    srv = serve_health(
        0,
        bridge.status,
        host="127.0.0.1",
        deliver=lambda t, m, q, r: bridge.deliver_direct(t, m, qos=q, retain=r),
        deliver_secret=secret,
    )
    port = srv.server_address[1]
    try:
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", "/health")
        resp = c.getresponse()
        assert resp.status == 200
        assert json.loads(resp.read())["ok"] is True
        c.close()

        def post(body: bytes, sig: str | None) -> int:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            headers = {"Content-Type": "application/json", "Content-Length": str(len(body))}
            if sig:
                headers["X-SubEtha-Signature"] = sig
            conn.request("POST", "/deliver", body=body, headers=headers)
            status = conn.getresponse().status
            conn.close()
            return status

        payload = json.dumps({"mqtt_topic": "home/bell", "qos": 2, "retain": True, "message": {"id": ulid(), "topic": "@a/b", "message": "ding"}}).encode()
        assert post(payload, None) == 401
        assert post(payload, sign("nope", payload)) == 401
        assert post(payload, sign(secret, payload)) == 204
        assert len(mqtt.sent) == 1
        assert mqtt.sent[0].topic == "home/bell"
        assert mqtt.sent[0].qos == 2
        assert mqtt.sent[0].retain is True

        bad = json.dumps({"mqtt_topic": "home/+/bad", "message": {}}).encode()
        assert post(bad, sign(secret, bad)) == 400
    finally:
        srv.shutdown()
        bridge.stop()
