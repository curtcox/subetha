"""Tests for Meshtastic gateway TOML config loading."""

from __future__ import annotations

from pathlib import Path

import pytest

from subetha.gateway import ConfigError
from subetha_meshtastic import load_config


def test_load_valid_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SUBETHA_TOKEN", "se_mesh_tok")
    cfg_path = tmp_path / "gateway.toml"
    cfg_path.write_text(
        """
relay_url = "https://subetha.us"
interface = "tcp"
tcp_host = "192.168.1.42"
health_port = 8080

[[topics]]
topic = "@alice/trail"
channel = 1
broadcast = true
allow = ["!A1B2C3D4"]
""",
        encoding="utf-8",
    )
    cfg = load_config(cfg_path)
    assert cfg.interface == "tcp"
    assert cfg.tcp_host == "192.168.1.42"
    assert cfg.token == "se_mesh_tok"
    assert len(cfg.topics) == 1
    assert cfg.topics[0].channel == 1
    assert cfg.topics[0].allow == frozenset({"!a1b2c3d4"})


def test_rejects_bad_channel_or_node_id(tmp_path: Path) -> None:
    bad_ch = tmp_path / "bad_ch.toml"
    bad_ch.write_text('interface = "serial"\n[[topics]]\ntopic = "@alice/x"\nchannel = 9\n', encoding="utf-8")
    with pytest.raises(ConfigError, match="channel"):
        load_config(bad_ch)

    bad_allow = tmp_path / "bad_allow.toml"
    bad_allow.write_text('interface = "serial"\n[[topics]]\ntopic = "@alice/x"\nallow = ["nope"]\n', encoding="utf-8")
    with pytest.raises(ConfigError, match="allow"):
        load_config(bad_allow)
