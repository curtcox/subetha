"""Running a gateway as a command."""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading
from typing import Any, Callable, Protocol

from .health import serve_health

LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"


class _Bridge(Protocol):
    def start(self) -> None: ...
    def stop(self) -> None: ...
    def status(self) -> dict[str, Any]: ...


def stop_on_signal() -> threading.Event:
    """An event that SIGINT and SIGTERM set."""
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    return stop


def run_gateway(
    argv: list[str] | None,
    *,
    prog: str,
    description: str,
    load_config: Callable[[str], Any],
    make_bridge: Callable[[Any], tuple[_Bridge, Callable[..., None]]],
    parse: Callable[[dict[str, Any]], tuple[Any, ...]],
) -> int:
    """``prog --config gateway.toml``: bridges until a signal. ``make_bridge`` returns the bridge and
    what handles a pushed delivery; ``parse`` is serve_health's."""
    parser = argparse.ArgumentParser(prog=prog, description=description)
    parser.add_argument("--config", required=True, help="Path to gateway.toml")
    parser.add_argument("--log-level", default="INFO")
    args = parser.parse_args(argv)

    logging.basicConfig(level=getattr(logging, args.log_level.upper(), logging.INFO), format=LOG_FORMAT)
    try:
        cfg = load_config(args.config)
    except ValueError as e:  # ConfigError, or a number that isn't one
        print(f"config error: {e}", file=sys.stderr)
        return 2

    bridge, deliver = make_bridge(cfg)
    bridge.start()
    server = None
    if cfg.health_port is not None:
        server = serve_health(
            cfg.health_port, bridge.status, cfg.health_host, parse=parse, deliver=deliver, deliver_secret=cfg.deliver_secret
        )
    stop_on_signal().wait()
    if server is not None:
        server.shutdown()
    bridge.stop()
    return 0
