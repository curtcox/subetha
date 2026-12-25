"""What every gateway between SubEtha and another network needs: the relay side as a port, resuming
where it left off, echo suppression, configuration, and the HTTP server the relay pushes to.

``gateways/`` in the SubEtha repository has complete gateways built on it (MQTT, Meshtastic,
Reticulum).
"""

from .config import ConfigError, read_toml, relay_settings, topic_tables
from .health import serve_health, verify_signature
from .relay import HttpRelayPort, RelayHandler, RelayPort
from .run import run_gateway, stop_on_signal
from .seen import RelaySeen
from .store import CursorStore, SubscriberStore

__all__ = [
    "ConfigError",
    "CursorStore",
    "HttpRelayPort",
    "RelayHandler",
    "RelayPort",
    "RelaySeen",
    "SubscriberStore",
    "read_toml",
    "relay_settings",
    "run_gateway",
    "serve_health",
    "stop_on_signal",
    "topic_tables",
    "verify_signature",
]
