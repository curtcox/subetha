"""What the relay's POST /deliver carries for a `meshtastic` endpoint (served by subetha.gateway)."""

from __future__ import annotations

from typing import Any

from .bridge import is_valid_destination


def parse_delivery(data: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """(destination, message): Bridge.deliver_direct's arguments."""
    dest, msg = data["destination"], data["message"]
    if not is_valid_destination(dest) or not isinstance(msg, dict):
        raise ValueError("bad payload")
    return dest.lower(), msg
