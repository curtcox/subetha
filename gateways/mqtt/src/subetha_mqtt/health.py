"""HTTP server for container health checks (GET /health) and relay-pushed MQTT deliveries
(POST /deliver), HMAC-signed via X-SubEtha-Signature: t=<unix>,v1=<hex>."""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from .bridge import is_valid_mqtt_topic

MAX_BODY = 64 * 1024
TOLERANCE_S = 300


def verify_signature(secret: str, body: bytes, header: str | None, now: float | None = None) -> bool:
    if not header or not secret:
        return False
    parts = dict(p.split("=", 1) for p in header.split(",") if "=" in p)
    try:
        t = int(parts.get("t", ""))
    except ValueError:
        return False
    if abs((now if now is not None else time.time()) - t) > TOLERANCE_S:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).hexdigest()
    return any(
        hmac.compare_digest(expected, v)
        for k, v in (p.split("=", 1) for p in header.split(",") if "=" in p)
        if k == "v1"
    )


def serve_health(
    port: int,
    status: Callable[[], dict[str, Any]],
    host: str = "0.0.0.0",
    deliver: Callable[[str, dict[str, Any], int, bool], None] | None = None,
    deliver_secret: str | None = None,
) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/deliver" or deliver is None or not deliver_secret:
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self.send_error(400)
                return
            if length <= 0 or length > MAX_BODY:
                self.send_error(413)
                return
            body = self.rfile.read(length)
            if not verify_signature(deliver_secret, body, self.headers.get("X-SubEtha-Signature")):
                self.send_error(401)
                return
            try:
                data = json.loads(body)
                mqtt_topic = data["mqtt_topic"]
                msg = data["message"]
                qos = data.get("qos", 1)
                retain = data.get("retain", False)
                if not is_valid_mqtt_topic(mqtt_topic) or not isinstance(msg, dict):
                    raise ValueError("bad payload")
                if qos not in (0, 1, 2) or not isinstance(retain, bool):
                    raise ValueError("bad mqtt options")
            except (ValueError, KeyError, TypeError):
                self.send_error(400)
                return
            try:
                deliver(mqtt_topic, msg, qos, retain)
            except Exception:  # noqa: BLE001
                self.send_error(503)
                return
            self.send_response(204)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if self.path not in ("/", "/health", "/healthz"):
                self.send_error(404)
                return
            body = json.dumps(status()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, name="mqtt-health", daemon=True).start()
    return server
