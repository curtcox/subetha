"""Wire helpers for the SubEtha client: topic paths, route headers and NDJSON lines."""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any, Mapping, Sequence


from .protocol import ROUTE_MODES, TRANSPORTS, is_topic


#: Read timeout for streaming subscriptions. ntfy-style servers send a keepalive at least every
#: 45-55 seconds, so a silent connection beyond this is treated as dead and reconnected.
STREAM_READ_TIMEOUT = 90.0


def _topic_path(topic: str | Sequence[str]) -> str:
    topics = [topic] if isinstance(topic, str) else list(topic)
    parts: list[str] = []
    for t in topics:
        parts.extend(t.split(","))
    if not parts:
        raise ValueError("at least one topic is required")
    for t in parts:
        if not is_topic(t):
            raise ValueError(f"invalid topic: {t!r}")
    return ",".join(parts)


def _normalize_route(route: str | Mapping[str, Any] | None) -> dict[str, Any] | None:
    if route is None:
        return None
    r = {"mode": route} if isinstance(route, str) else {k: v for k, v in route.items() if v is not None}
    if "mode" in r and r["mode"] not in ROUTE_MODES:
        raise ValueError(f"invalid route mode: {r['mode']!r}")
    for key in ("deny", "allow"):
        if key in r:
            if isinstance(r[key], str):
                r[key] = [t.strip() for t in r[key].split(",") if t.strip()]
            bad = [t for t in r[key] if t not in TRANSPORTS]
            if bad:
                raise ValueError(f"unknown transport(s) in route.{key}: {bad}")
            r[key] = list(r[key])
    return r or None


def _route_headers(route: Mapping[str, Any]) -> dict[str, str]:
    h: dict[str, str] = {}
    if "mode" in route:
        h["X-Route-Mode"] = route["mode"]
    if "max_cost_usd_micros" in route:
        usd = Decimal(int(route["max_cost_usd_micros"])) / Decimal(1_000_000)
        h["X-Max-Cost"] = format(usd.normalize(), "f")
    if route.get("deny"):
        h["X-Deny"] = ",".join(route["deny"])
    if route.get("allow"):
        h["X-Allow"] = ",".join(route["allow"])
    if "deadline_s" in route:
        h["X-Deadline"] = str(int(route["deadline_s"]))
    return h


def _header_safe(s: str) -> bool:
    return s.isascii() and "\r" not in s and "\n" not in s



def _parse_line(line: str) -> dict[str, Any] | None:
    line = line.strip()
    if not line:
        return None
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    return msg if isinstance(msg, dict) else None
