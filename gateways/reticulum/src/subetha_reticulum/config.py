"""Gateway configuration (TOML). See gateway.example.toml."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from subetha import DEFAULT_BASE_URL
from subetha.gateway import ConfigError, read_toml, relay_settings, topic_tables

from .bridge import TopicMapping
from .lxmf_rns import DELIVERY_METHODS

_HASH_RE = re.compile(r"[0-9a-f]{32}")


@dataclass
class GatewayConfig:
    relay_url: str = DEFAULT_BASE_URL
    token: str | None = None
    data_dir: Path = Path("data")
    #: Seconds between LXMF announces of every topic destination (0 = only at startup).
    announce_interval: int = 1800
    reticulum_config_dir: Path | None = None
    propagation_node: str | None = None
    delivery_method: str = "direct"
    stamp_cost: int | None = None
    #: Port for a tiny HTTP health endpoint (needed by Cloudflare Containers). None = off.
    health_port: int | None = None
    health_host: str = "0.0.0.0"
    #: Shared secret for POST /deliver (relay LXMF_GATEWAY_SECRET). None = /deliver disabled.
    deliver_secret: str | None = None
    topics: list[TopicMapping] = field(default_factory=list)


def _hash(value: Any, where: str) -> str:
    if not isinstance(value, str) or not _HASH_RE.fullmatch(value.strip().lower().strip("<>")):
        raise ConfigError(f"{where}: expected a 32-character hex LXMF address, got {value!r}")
    return value.strip().lower().strip("<>")


def parse_config(data: Mapping[str, Any], base_dir: Path = Path("."), env: Mapping[str, str] | None = None) -> GatewayConfig:
    cfg = GatewayConfig(**relay_settings(data, env))

    def path(key: str, default: Path | None) -> Path | None:
        v = data.get(key)
        if v is None or v == "":
            return default
        p = Path(os.path.expanduser(str(v)))
        return p if p.is_absolute() else (base_dir / p)

    cfg.data_dir = path("data_dir", base_dir / "data")  # type: ignore[assignment]
    cfg.reticulum_config_dir = path("reticulum_config_dir", None)

    interval = data.get("announce_interval", cfg.announce_interval)
    if not isinstance(interval, int) or interval < 0:
        raise ConfigError("announce_interval must be a non-negative integer (seconds)")
    cfg.announce_interval = interval

    if data.get("propagation_node"):
        cfg.propagation_node = _hash(data["propagation_node"], "propagation_node")
    cfg.delivery_method = data.get("delivery_method", "direct")
    if cfg.delivery_method not in DELIVERY_METHODS:
        raise ConfigError(f"delivery_method must be one of {', '.join(DELIVERY_METHODS)}")
    if cfg.delivery_method == "propagated" and not cfg.propagation_node:
        raise ConfigError("delivery_method = 'propagated' needs propagation_node")
    if data.get("stamp_cost") is not None:
        cfg.stamp_cost = int(data["stamp_cost"])

    for where, topic, t in topic_tables(data):
        allow = t.get("allow", [])
        if not isinstance(allow, list):
            raise ConfigError(f"{where}.allow: must be a list of LXMF addresses")
        cfg.topics.append(
            TopicMapping(
                topic=topic,
                name=t.get("name"),
                publish=bool(t.get("publish", True)),
                deliver=bool(t.get("deliver", True)),
                allow=frozenset(_hash(a, f"{where}.allow") for a in allow),
            )
        )
    if not cfg.topics:
        raise ConfigError("at least one [[topics]] entry is required")
    return cfg


def load_config(path: str | Path, env: Mapping[str, str] | None = None) -> GatewayConfig:
    return parse_config(read_toml(path), base_dir=Path(path).resolve().parent, env=env)
