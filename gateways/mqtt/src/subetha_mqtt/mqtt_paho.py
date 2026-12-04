"""Real MqttPort backed by paho-mqtt (optional dependency: `pip install ".[mqtt]"`)."""

from __future__ import annotations

import logging
import ssl
import threading
from typing import Any

from .ports import MqttHandler, MqttMessage, MqttPort

log = logging.getLogger(__name__)


class PahoMqttPort(MqttPort):
    def __init__(
        self,
        host: str,
        port: int = 1883,
        *,
        tls: bool = False,
        username: str | None = None,
        password: str | None = None,
        client_id: str = "subetha-mqtt-gateway",
    ) -> None:
        self.host = host
        self.port = port
        self.tls = tls
        self.username = username
        self.password = password
        self.client_id = client_id
        self._handler: MqttHandler | None = None
        self._subs: list[tuple[str, int]] = []
        self._lock = threading.Lock()
        self._client: Any = None

    def set_handler(self, handler: MqttHandler) -> None:
        self._handler = handler

    def start(self) -> None:
        try:
            import paho.mqtt.client as paho  # type: ignore[import-not-found]
        except ImportError as e:
            raise RuntimeError("paho-mqtt is required to connect to a broker: pip install 'subetha-mqtt-gateway[mqtt]'") from e

        client = paho.Client(paho.CallbackAPIVersion.VERSION2, client_id=self.client_id)
        if self.username is not None:
            client.username_pw_set(self.username, self.password)
        if self.tls:
            client.tls_set(cert_reqs=ssl.CERT_REQUIRED)

        def on_connect(_c: Any, _ud: Any, _flags: Any, rc: Any, _props: Any = None) -> None:
            if rc != 0:
                log.error("MQTT broker rejected connect: %s", rc)
                return
            with self._lock:
                for topic, qos in self._subs:
                    client.subscribe(topic, qos=qos)

        def on_message(_c: Any, _ud: Any, msg: Any) -> None:
            if self._handler is None:
                return
            try:
                self._handler(MqttMessage(topic=msg.topic, payload=bytes(msg.payload), qos=int(msg.qos), retain=bool(msg.retain)))
            except Exception:  # noqa: BLE001
                log.exception("MQTT message handler failed on %s", msg.topic)

        client.on_connect = on_connect
        client.on_message = on_message
        client.connect(self.host, self.port, keepalive=60)
        client.loop_start()
        self._client = client

    def stop(self) -> None:
        if self._client is not None:
            try:
                self._client.loop_stop()
                self._client.disconnect()
            finally:
                self._client = None

    def subscribe(self, mqtt_topic: str, qos: int = 1) -> None:
        with self._lock:
            self._subs.append((mqtt_topic, qos))
        if self._client is not None:
            self._client.subscribe(mqtt_topic, qos=qos)

    def publish(self, mqtt_topic: str, payload: bytes, *, qos: int = 1, retain: bool = False) -> None:
        if self._client is None:
            raise RuntimeError("MQTT client not started")
        info = self._client.publish(mqtt_topic, payload=payload, qos=qos, retain=retain)
        info.wait_for_publish(timeout=10)
