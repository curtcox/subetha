"""The settings every gateway's TOML file shares."""

from __future__ import annotations

import os
import tomllib
from pathlib import Path
from typing import Any, Iterator, Mapping

from ..client import DEFAULT_BASE_URL
from ..protocol import is_topic


class ConfigError(ValueError):
    pass


def read_toml(path: str | Path) -> dict[str, Any]:
    try:
        return tomllib.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ConfigError(f"could not read config {path}: {e}") from e


def relay_settings(raw: Mapping[str, Any], env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """``relay_url``, ``token``, ``health_port``, ``health_host`` and ``deliver_secret``. A secret in
    the file wins over the variable that ``token_env`` or ``deliver_secret_env`` names."""
    env = os.environ if env is None else env

    def secret(key: str, default_env: str) -> str | None:
        name = raw.get(f"{key}_env", default_env)
        return raw.get(key) or (env.get(str(name)) if name else None) or None

    return {
        "relay_url": str(raw.get("relay_url", DEFAULT_BASE_URL)).rstrip("/"),
        "token": secret("token", "SUBETHA_TOKEN"),
        "health_port": int(raw["health_port"]) if raw.get("health_port") is not None else None,
        "health_host": str(raw.get("health_host", "0.0.0.0")),
        "deliver_secret": secret("deliver_secret", "SUBETHA_DELIVER_SECRET"),
    }


def topic_tables(raw: Mapping[str, Any]) -> Iterator[tuple[str, str, dict[str, Any]]]:
    """Each ``[[topics]]`` entry as (where, topic, table), its topic checked: ``where`` names the entry
    in further errors."""
    entries = raw.get("topics", [])
    if not isinstance(entries, list):
        raise ConfigError("topics must be [[topics]] tables")
    seen: set[str] = set()
    for i, entry in enumerate(entries):
        where = f"topics[{i}]"
        if not isinstance(entry, dict):
            raise ConfigError(f"{where} must be a table")
        topic = entry.get("topic")
        if not isinstance(topic, str) or not is_topic(topic):
            raise ConfigError(f"{where}.topic is not a valid SubEtha topic: {topic!r}")
        if topic in seen:
            raise ConfigError(f"{where}: duplicate topic {topic}")
        seen.add(topic)
        yield where, topic, entry
