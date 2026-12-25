"""Tests for MQTT gateway TOML config loading."""

from __future__ import annotations

from pathlib import Path

import pytest

from subetha.gateway import ConfigError
from subetha_mqtt import load_config


def test_load_valid_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SUBETHA_TOKEN", "se_test_token")
    monkeypatch.setenv("MQTT_PASSWORD", "s3cret")
    cfg_path = tmp_path / "gateway.toml"
    cfg_path.write_text(
        """
relay_url = "https://staging.subetha.us/"
broker_host = "broker.example.com"
broker_tls = true
broker_username = "subetha"
health_port = 8080

[[topics]]
topic = "@alice/sensors"
mqtt_topic = "home/sensors"
ack_topic = "home/sensors/ack"
qos = 2
retain = true
payload_format = "text"
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.relay_url == "https://staging.subetha.us"
    assert cfg.token == "se_test_token"
    assert cfg.broker_host == "broker.example.com"
    assert cfg.broker_port == 8883
    assert cfg.broker_password == "s3cret"
    assert len(cfg.topics) == 1
    assert cfg.topics[0].qos == 2
    assert cfg.topics[0].retain is True


def test_rejects_wildcard_mqtt_topic(tmp_path: Path) -> None:
    cfg_path = tmp_path / "bad.toml"
    cfg_path.write_text(
        """
broker_host = "broker.example.com"

[[topics]]
topic = "@alice/sensors"
mqtt_topic = "home/+/temp"
""",
        encoding="utf-8",
    )
    with pytest.raises(ConfigError, match="mqtt_topic"):
        load_config(cfg_path)
