"""Tests for GET /health and HMAC-signed POST /deliver on the Meshtastic gateway."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import time

from meshtastic_fakes import FakeMeshPort, FakeRelayPort
from subetha.protocol import ulid
from subetha_meshtastic import Bridge
from subetha_meshtastic.health import serve_health, verify_signature


def sign(secret: str, body: bytes, t: int | None = None) -> str:
    ts = int(time.time()) if t is None else t
    sig = hmac.new(secret.encode(), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


def test_verify_signature() -> None:
    body = b'{"destination":"!a1b2c3d4","message":{}}'
    hdr = sign("sec", body, t=1000)
    assert verify_signature("sec", body, hdr, now=1050)
    assert not verify_signature("sec", body, hdr, now=2000)
    assert not verify_signature("wrong", body, hdr, now=1050)


def test_health_and_deliver_http() -> None:
    mesh = FakeMeshPort("!cafe1234")
    relay = FakeRelayPort()
    bridge = Bridge(mesh, relay, [])
    bridge.start()
    secret = "mesh-deliver-secret"
    srv = serve_health(0, bridge.status, host="127.0.0.1", deliver=bridge.deliver_direct, deliver_secret=secret)
    port = srv.server_address[1]
    try:
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", "/health")
        resp = c.getresponse()
        assert resp.status == 200
        status = json.loads(resp.read())
        assert status["ok"] is True
        assert status["node_id"] == "!cafe1234"
        c.close()

        def post(body: bytes, sig: str | None) -> int:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            headers = {"Content-Type": "application/json", "Content-Length": str(len(body))}
            if sig:
                headers["X-SubEtha-Signature"] = sig
            conn.request("POST", "/deliver", body=body, headers=headers)
            st = conn.getresponse().status
            conn.close()
            return st

        dm = json.dumps({"destination": "!a1b2c3d4", "message": {"id": ulid(), "topic": "@a/b", "title": "SOS", "message": "Help"}}).encode()
        assert post(dm, None) == 401
        assert post(dm, sign("wrong", dm)) == 401
        assert post(dm, sign(secret, dm)) == 204
        assert mesh.sent[0] == {"text": "SOS: Help", "destination": "!a1b2c3d4", "channel": 0}

        ch = json.dumps({"destination": "channel:4", "message": {"id": ulid(), "topic": "@a/b", "message": "All clear"}}).encode()
        assert post(ch, sign(secret, ch)) == 204
        assert mesh.sent[1] == {"text": "All clear", "destination": "^all", "channel": 4}

        bad = json.dumps({"destination": "channel:9", "message": {}}).encode()
        assert post(bad, sign(secret, bad)) == 400
    finally:
        srv.shutdown()
        bridge.stop()
