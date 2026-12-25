"""What the relay's POST /deliver carries for an `lxmf` endpoint (served by subetha.gateway)."""

from __future__ import annotations

from typing import Any


def parse_delivery(data: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """(destination, message): Bridge.deliver_direct's arguments."""
    dest, msg = data["destination"], data["message"]
    if not isinstance(dest, str) or len(dest) != 32 or not isinstance(msg, dict):
        raise ValueError("bad payload")
    int(dest, 16)
    return dest.lower(), msg
