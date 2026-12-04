"""CLI entrypoint for the SubEtha MQTT gateway."""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading

from .bridge import Bridge
from .config import ConfigError, load_config
from .health import serve_health
from .mqtt_paho import PahoMqttPort
from .relay_http import HttpRelayPort
from .store import CursorStore


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="subetha-mqtt", description="Bridge MQTT topics to SubEtha topics")
    parser.add_argument("--config", required=True, help="Path to gateway.toml")
    parser.add_argument("--log-level", default="INFO")
    args = parser.parse_args(argv)

    logging.basicConfig(level=getattr(logging, args.log_level.upper(), logging.INFO), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        cfg = load_config(args.config)
    except ConfigError as e:
        print(f"config error: {e}", file=sys.stderr)
        return 2

    store = CursorStore(cfg.data_dir / "state.json")
    mqtt = PahoMqttPort(
        cfg.broker_host,
        cfg.broker_port,
        tls=cfg.broker_tls,
        username=cfg.broker_username,
        password=cfg.broker_password,
        client_id=cfg.client_id,
    )
    relay = HttpRelayPort(cfg.relay_url, token=cfg.token)
    bridge = Bridge(mqtt, relay, cfg.topics, store=store)
    bridge.start()

    server = None
    if cfg.health_port is not None:
        deliver = (lambda t, m, q, r: bridge.deliver_direct(t, m, qos=q, retain=r)) if cfg.deliver_secret else None
        server = serve_health(cfg.health_port, bridge.status, host=cfg.health_host, deliver=deliver, deliver_secret=cfg.deliver_secret)

    stop = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    stop.wait()

    if server is not None:
        server.shutdown()
    bridge.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
