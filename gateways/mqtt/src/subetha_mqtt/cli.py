"""CLI entrypoint for the SubEtha MQTT gateway."""

from __future__ import annotations

from subetha.gateway import CursorStore, HttpRelayPort, run_gateway

from .bridge import Bridge
from .config import GatewayConfig, load_config
from .delivery import parse_delivery
from .mqtt_paho import PahoMqttPort


def make_bridge(cfg: GatewayConfig):
    mqtt = PahoMqttPort(
        cfg.broker_host,
        cfg.broker_port,
        tls=cfg.broker_tls,
        username=cfg.broker_username,
        password=cfg.broker_password,
        client_id=cfg.client_id,
    )
    relay = HttpRelayPort(cfg.relay_url, token=cfg.token)
    bridge = Bridge(mqtt, relay, cfg.topics, store=CursorStore(cfg.data_dir / "state.json"))
    return bridge, bridge.deliver_direct


def main(argv: list[str] | None = None) -> int:
    return run_gateway(
        argv,
        prog="subetha-mqtt",
        description="Bridge MQTT topics to SubEtha topics",
        load_config=load_config,
        make_bridge=make_bridge,
        parse=parse_delivery,
    )


if __name__ == "__main__":
    raise SystemExit(main())
