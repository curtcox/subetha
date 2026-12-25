"""CLI entrypoint for the SubEtha Meshtastic / LoRa gateway."""

from __future__ import annotations

from subetha.gateway import HttpRelayPort, SubscriberStore, run_gateway

from .bridge import Bridge
from .config import GatewayConfig, load_config
from .delivery import parse_delivery
from .mesh_radio import RadioMeshPort


def make_bridge(cfg: GatewayConfig):
    mesh = RadioMeshPort(cfg.interface, device=cfg.device, tcp_host=cfg.tcp_host)
    relay = HttpRelayPort(cfg.relay_url, token=cfg.token)
    bridge = Bridge(mesh, relay, cfg.topics, store=SubscriberStore(cfg.data_dir / "state.json"))
    return bridge, bridge.deliver_direct


def main(argv: list[str] | None = None) -> int:
    return run_gateway(
        argv,
        prog="subetha-meshtastic",
        description="Bridge Meshtastic/LoRa channels to SubEtha topics",
        load_config=load_config,
        make_bridge=make_bridge,
        parse=parse_delivery,
    )


if __name__ == "__main__":
    raise SystemExit(main())
