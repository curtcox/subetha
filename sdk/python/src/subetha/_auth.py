"""Request authentication for the SubEtha client: device-key signatures and devicebasedauth.org."""

from __future__ import annotations

import time
from typing import Any, Iterator

import httpx

from .protocol import DeviceKey, sign_request



class DeviceAuth(httpx.Auth):
    """Signs every request with an enrolled device's key (spec §8.1, ``subetha-req-v2``) instead
    of sending a bearer token. Usable on any ``httpx.Client``: ``httpx.Client(auth=DeviceAuth(key))``.
    """

    requires_request_body = True

    def __init__(self, key: DeviceKey, clock: Any = None) -> None:
        self.key = key
        self.clock = clock or (lambda: int(time.time()))

    def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        request.headers.pop("authorization", None)
        signed = sign_request(self.key, request.method, str(request.url), request.content, request.headers.multi_items(), self.clock())
        request.headers.update(signed)
        yield request

class DbaAuth(httpx.Auth):
    """Authenticates every request as a devicebasedauth.org device: ``dba`` is anything with
    ``headers(method, url)`` (or a callable ``(method, url)``) returning that request's
    ``Authorization: DBA …`` and ``DPoP`` headers, such as a wrapper around ``dba headers METHOD URL``.
    """

    def __init__(self, dba: Any) -> None:
        self.dba = dba

    def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        request.headers.pop("authorization", None)
        get = getattr(self.dba, "headers", self.dba)
        request.headers.update(dict(get(request.method, str(request.url))))
        yield request
