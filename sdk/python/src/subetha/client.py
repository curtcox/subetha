"""HTTP client for the SubEtha relay (spec §8, ntfy-compatible)."""

from __future__ import annotations

import time
from typing import Any, Mapping

import httpx

from . import __version__
from .errors import SubEthaError
from .protocol import DeviceKey

from ._auth import DbaAuth, DeviceAuth
from ._control import ControlMixin
from ._publish import PublishMixin
from ._receive import ReceiveMixin
from ._topic_keys import TopicKeysMixin



DEFAULT_BASE_URL = "https://subetha.us"

__all__ = ["DEFAULT_BASE_URL", "Client", "DbaAuth", "DeviceAuth"]


class Client(PublishMixin, ReceiveMixin, TopicKeysMixin, ControlMixin):
    """A synchronous SubEtha client.

    >>> c = Client(token="se_...")
    >>> c.publish("@alice/doorbell", "Opened", title="Front door", priority="high")
    >>> for msg in c.subscribe("@alice/doorbell"):
    ...     print(msg["message"])

    Pass ``transport`` (e.g. ``httpx.MockTransport``) or a ready ``http_client`` for testing.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        token: str | None = None,
        *,
        timeout: float = 30.0,
        transport: httpx.BaseTransport | None = None,
        http_client: httpx.Client | None = None,
        user_agent: str | None = None,
        device_key: DeviceKey | None = None,
        sign_requests: bool = False,
        topic_keys: Mapping[str, tuple[str, bytes]] | None = None,
        dba: Any = None,
    ) -> None:
        """``sign_requests=True`` authenticates every request with ``device_key`` (a signing key
        attached with ``attach_device_key``, spec §8.1) instead of ``token``. ``dba`` authenticates
        every request as a devicebasedauth.org device instead (see ``DbaAuth``)."""
        if sign_requests and device_key is None:
            raise ValueError("sign_requests needs a device_key")
        if sign_requests and dba is not None:
            raise ValueError("use either sign_requests or dba, not both")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.device_key = device_key
        self.topic_keys: dict[str, tuple[str, bytes]] = {}
        if topic_keys:
            for t, kv in topic_keys.items():
                self.set_topic_key(t, kv)
        headers = {"User-Agent": user_agent or f"subetha-python/{__version__}"}
        if token and not sign_requests and dba is None:
            headers["Authorization"] = f"Bearer {token}"
        auth: httpx.Auth | None = DeviceAuth(device_key) if sign_requests and device_key is not None else DbaAuth(dba) if dba is not None else None
        if http_client is not None:
            self._http = http_client
            self._http.headers.update(headers)
            if auth is not None:
                self._http.auth = auth
            self._owns_http = False
        else:
            self._http = httpx.Client(base_url=self.base_url, headers=headers, timeout=timeout, transport=transport, auth=auth)
            self._owns_http = True
        #: Used between reconnect attempts; replaceable in tests.
        self.sleep = time.sleep

    # -- lifecycle --

    def close(self) -> None:
        if self._owns_http:
            self._http.close()

    def __enter__(self) -> Client:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # -- helpers --

    @staticmethod
    def _json(resp: httpx.Response) -> dict[str, Any]:
        if resp.status_code >= 400:
            raise SubEthaError.from_response(resp)
        if not resp.content:
            return {}
        try:
            data = resp.json()
        except ValueError:
            return {"raw": resp.text}
        return data if isinstance(data, dict) else {"result": data}
