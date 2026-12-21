"""Receiving for ``Client``: poll, fetch and streaming subscribe, with verification and decryption."""

from __future__ import annotations

import threading
from typing import Any, Iterator, Sequence

import httpx

from .errors import SubEthaError
from .protocol import Deduper, decrypt_envelope, verify_envelope
from ._wire import STREAM_READ_TIMEOUT, _parse_line, _topic_path


class ReceiveMixin:
    """Part of ``Client`` (client.py); expects its ``_http``, ``_json`` and other members."""

    # -- poll / subscribe --

    def _process_incoming(self, msg: dict[str, Any], *, verify: bool, require_signature: bool, raw: bool) -> dict[str, Any] | None:
        if require_signature and not msg.get("sig"):
            return None
        if (verify or require_signature) and msg.get("sig") and not verify_envelope(msg):
            return None
        if not raw and msg.get("enc") and isinstance(msg.get("topic"), str):
            tk = self.topic_keys.get(msg["topic"])
            if tk is not None:
                opened = decrypt_envelope(msg, tk[1])
                if opened is not None:
                    return opened
        return msg

    def poll(
        self,
        topic: str | Sequence[str],
        since: str | int | None = None,
        *,
        priority: Sequence[int] | None = None,
        tags: Sequence[str] | None = None,
        tags_any: Sequence[str] | None = None,
        verify: bool = False,
        require_signature: bool = False,
        raw: bool = False,
        id: str | None = None,
    ) -> list[dict[str, Any]]:
        """Returns cached messages (``GET /<topic>/json?poll=1``); with ``id``, just that one."""
        params: dict[str, str] = {"poll": "1"}
        if id is not None:
            params["id"] = id
        elif since is not None:
            params["since"] = str(since)
        if priority:
            params["priority"] = ",".join(str(p) for p in priority)
        if tags:
            params["tags"] = ",".join(str(t) for t in tags)
        if tags_any:
            params["tags_any"] = ",".join(str(t) for t in tags_any)
        resp = self._http.get(f"/{_topic_path(topic)}/json", params=params)
        if resp.status_code >= 400:
            raise SubEthaError.from_response(resp)
        out = []
        for line in resp.text.splitlines():
            msg = _parse_line(line)
            if msg is not None and msg.get("event", "message") == "message":
                processed = self._process_incoming(msg, verify=verify, require_signature=require_signature, raw=raw)
                if processed is not None:
                    out.append(processed)
        return out

    def fetch_message(self, topic: str, id: str) -> dict[str, Any] | None:
        """One cached message by id (say, the rest of a trimmed push), or None if unknown or expired."""
        msgs = self.poll(topic, id=id)
        return msgs[0] if msgs else None

    def subscribe(
        self,
        topic: str | Sequence[str],
        since: str | int | None = None,
        *,
        priority: Sequence[int] | None = None,
        tags: Sequence[str] | None = None,
        tags_any: Sequence[str] | None = None,
        dedupe: bool | Deduper = True,
        reconnect: bool = True,
        max_reconnects: int | None = None,
        retry_delay: float = 1.0,
        max_retry_delay: float = 30.0,
        auto_ack: bool = False,
        verify: bool = False,
        require_signature: bool = False,
        raw: bool = False,
        stop: threading.Event | None = None,
    ) -> Iterator[dict[str, Any]]:
        """Yields messages from the NDJSON stream (``GET /<topic>/json``).

        Drops duplicates by id (spec §6) and, when the connection ends or fails, reconnects
        with ``since=<last id>`` using exponential backoff. Client errors (4xx other than 429)
        are raised. ``max_reconnects`` caps the total number of reconnects (None = forever).
        Set ``stop`` to end the generator at the next line or reconnect.
        """
        path = f"/{_topic_path(topic)}/json"
        deduper = dedupe if isinstance(dedupe, Deduper) else (Deduper() if dedupe else None)
        last: str | int | None = since
        failures = 0  # consecutive failed or empty connections, for backoff
        reconnects = 0  # total, for max_reconnects
        timeout = httpx.Timeout(self._http.timeout.connect or 30.0, read=STREAM_READ_TIMEOUT)
        while True:
            if stop is not None and stop.is_set():
                return
            params: dict[str, str] = {}
            if last is not None:
                params["since"] = str(last)
            if priority:
                params["priority"] = ",".join(str(p) for p in priority)
            if tags:
                params["tags"] = ",".join(str(t) for t in tags)
            if tags_any:
                params["tags_any"] = ",".join(str(t) for t in tags_any)
            error: Exception | None = None
            delay_hint: float | None = None
            try:
                with self._http.stream("GET", path, params=params, timeout=timeout) as resp:
                    if resp.status_code >= 400:
                        resp.read()
                        err = SubEthaError.from_response(resp)
                        if not err.retryable:
                            raise err
                        error, delay_hint = err, err.retry_after
                    else:
                        for line in resp.iter_lines():
                            if stop is not None and stop.is_set():
                                return
                            msg = _parse_line(line)
                            if msg is None:
                                continue
                            if msg.get("event", "message") != "message":
                                continue
                            failures = 0
                            if deduper is not None and not deduper.accept(msg):
                                continue
                            if msg.get("id"):
                                last = msg["id"]  # only advance on new messages
                            processed = self._process_incoming(msg, verify=verify, require_signature=require_signature, raw=raw)
                            if processed is None:
                                continue
                            if auto_ack and processed.get("id") and processed.get("topic"):
                                try:
                                    self.ack(str(processed["topic"]), str(processed["id"]), "stream")
                                except Exception:
                                    pass
                            yield processed
            except httpx.TransportError as e:
                error = e
            if not reconnect:
                if error is not None:
                    raise error
                return
            failures += 1
            reconnects += 1
            if max_reconnects is not None and reconnects > max_reconnects:
                if error is not None:
                    raise error
                return
            delay = delay_hint if delay_hint is not None else min(max_retry_delay, retry_delay * 2 ** (failures - 1))
            if stop is not None:
                if stop.wait(delay):
                    return
            elif delay > 0:
                self.sleep(delay)
