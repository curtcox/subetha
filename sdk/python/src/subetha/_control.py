"""The control plane for ``Client``: account, billing, topics, names, tokens, devices, endpoints, subscriptions and push."""

from __future__ import annotations

from typing import Any, Mapping, Sequence


from .errors import SubEthaError
from .protocol import DeviceKey, enrollment_proof


class ControlMixin:
    """Part of ``Client`` (client.py); expects its ``_http``, ``_json`` and other members."""

    # -- control plane --

    def account(self) -> dict[str, Any]:
        return self._json(self._http.get("/v1/account"))

    def update_account(self, **body: Any) -> dict[str, Any]:
        return self._json(self._http.patch("/v1/account", json=body))

    def balance(self) -> dict[str, Any]:
        return self._json(self._http.get("/v1/balance"))

    def ledger(self, *, after: int = 0, limit: int = 100) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/ledger", params={"after": str(after), "limit": str(limit)})).get("entries", []))

    def usage(self, *, days: int = 30) -> dict[str, Any]:
        return self._json(self._http.get("/v1/usage", params={"days": str(days)}))

    def audit(self, *, limit: int = 50, before: int | None = None) -> dict[str, Any]:
        params = {"limit": str(limit)}
        if before is not None:
            params["before"] = str(before)
        return self._json(self._http.get("/v1/audit", params=params))

    def payments(self, *, limit: int = 50) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/payments", params={"limit": str(limit)})).get("payments", []))

    def receipt(self, payment_id: str) -> str:
        resp = self._http.get(f"/v1/payments/{payment_id}/receipt")
        if resp.status_code >= 400:
            raise SubEthaError.from_response(resp)
        return resp.text

    def checkout(self, amount_usd: float, *, save_card: bool = False, success_url: str | None = None, cancel_url: str | None = None) -> dict[str, Any]:
        """Deprecated: money moved to tally. The relay answers ``money_moved`` (410) with
        ``topup_url``, where the linked devicebasedauth.org identity adds money."""
        payload: dict[str, Any] = {"amount_usd": amount_usd}
        if save_card:
            payload["save_card"] = True
        if success_url is not None:
            payload["success_url"] = success_url
        if cancel_url is not None:
            payload["cancel_url"] = cancel_url
        return self._json(self._http.post("/v1/billing/checkout", json=payload))

    def prices(self) -> dict[str, Any]:
        return self._json(self._http.get("/v1/prices"))

    def trace(self, topic: str, message_id: str) -> dict[str, Any]:
        return self._json(self._http.get(f"/v1/traces/{message_id}", params={"topic": topic}))

    def redeliver(self, topic: str, message_id: str, subscription: str) -> dict[str, Any]:
        """Delivers a stored message to one endpoint subscription again (``POST /v1/redeliver``), the
        replay for a dead letter. Owner only."""
        return self._json(self._http.post("/v1/redeliver", json={"topic": topic, "id": message_id, "subscription": subscription}))

    def topics(self) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/topics")).get("topics", []))

    def topic(self, topic: str) -> dict[str, Any]:
        return self._json(self._http.get(f"/v1/topics/{topic}"))

    def configure_topic(self, topic: str, policy: Mapping[str, Any]) -> dict[str, Any]:
        return self._json(self._http.put(f"/v1/topics/{topic}", json={"policy": dict(policy)}))

    def delete_topic(self, topic: str) -> dict[str, Any]:
        return self._json(self._http.delete(f"/v1/topics/{topic}"))

    def name(self, name: str) -> dict[str, Any]:
        """A global topic name's status and price (``GET /v1/names/{name}``)."""
        return self._json(self._http.get(f"/v1/names/{name}"))

    def names(self, *, for_sale: bool = False) -> list[dict[str, Any]]:
        """Your global names, or with ``for_sale`` the ones other accounts are selling."""
        return list(self._json(self._http.get("/v1/names", params={"for_sale": "1"} if for_sale else None)).get("names", []))

    def buy_name(self, name: str, max_price_usd_micros: int) -> dict[str, Any]:
        """Buys a global name for at most ``max_price_usd_micros``. Not refundable."""
        return self._json(self._http.post(f"/v1/names/{name}/buy", json={"max_price_usd_micros": max_price_usd_micros}))

    def sell_name(self, name: str, ask_usd_micros: int | None) -> dict[str, Any]:
        """Puts your name up for sale, or takes it off (``None``). A sale deletes the topic's contents."""
        return self._json(self._http.patch(f"/v1/names/{name}", json={"ask_usd_micros": ask_usd_micros}))

    def list_tokens(self) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/tokens")).get("tokens", []))

    def create_token(self, **body: Any) -> dict[str, Any]:
        return self._json(self._http.post("/v1/tokens", json=body))

    def revoke_token(self, token_id: str) -> dict[str, Any]:
        return self._json(self._http.delete(f"/v1/tokens/{token_id}"))

    def list_devices(self) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/devices")).get("devices", []))

    def update_device(self, device_id: str, **body: Any) -> dict[str, Any]:
        return self._json(self._http.patch(f"/v1/devices/{device_id}", json=body))

    def revoke_device(self, device_id: str) -> dict[str, Any]:
        return self._json(self._http.delete(f"/v1/devices/{device_id}"))

    def attach_device_key(self, name: str | None = None, capabilities: Sequence[str] = (), key: DeviceKey | None = None) -> dict[str, Any]:
        """As a devicebasedauth.org device (``dba=``), attaches an Ed25519 signing key (``key`` or
        ``device_key``): topic keys can then be sealed to it, and it can sign requests and messages.
        The DBA device needs grants for ``subetha:publish`` and ``subetha:subscribe`` on every topic."""
        k = key or self.device_key
        if k is None:
            raise ValueError("attach_device_key needs a device_key")
        body: dict[str, Any] = dict(enrollment_proof(k))
        if name is not None:
            body["name"] = name
        if capabilities:
            body["capabilities"] = list(capabilities)
        return self._json(self._http.post("/v1/devices/dba", json=body))

    def dba_link(self) -> dict[str, Any]:
        """The account's devicebasedauth.org link: ``linked``, ``dba_account``, ``issuer``, ``audience``."""
        return self._json(self._http.get("/v1/dba/link"))

    def start_dba_link(self) -> dict[str, Any]:
        """Starts linking (signed-in console sessions): open ``url``; devicebasedauth.org returns to /auth/dba/callback."""
        return self._json(self._http.post("/v1/dba/link/start", json={}))

    def finish_dba_link(self, code: str, state: str) -> dict[str, Any]:
        return self._json(self._http.post("/v1/dba/link/finish", json={"code": code, "state": state}))

    def unlink_dba(self) -> dict[str, Any]:
        return self._json(self._http.delete("/v1/dba/link"))

    def list_endpoints(self) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/endpoints")).get("endpoints", []))

    def create_endpoint(self, kind: str, address: str, **extra: Any) -> dict[str, Any]:
        return self._json(self._http.post("/v1/endpoints", json={"kind": kind, "address": address, **extra}))

    def verify_endpoint(self, endpoint_id: str, code: str) -> dict[str, Any]:
        return self._json(self._http.post(f"/v1/endpoints/{endpoint_id}/verify", json={"code": code}))

    def update_endpoint(self, endpoint_id: str, **body: Any) -> dict[str, Any]:
        return self._json(self._http.patch(f"/v1/endpoints/{endpoint_id}", json=body))

    def test_endpoint(self, endpoint_id: str, **body: Any) -> dict[str, Any]:
        return self._json(self._http.post(f"/v1/endpoints/{endpoint_id}/test", json=body))

    def delete_endpoint(self, endpoint_id: str) -> dict[str, Any]:
        return self._json(self._http.delete(f"/v1/endpoints/{endpoint_id}"))

    def list_subscriptions(self) -> list[dict[str, Any]]:
        return list(self._json(self._http.get("/v1/subscriptions")).get("subscriptions", []))

    def create_subscription(self, topic: str, endpoint_id: str, **extra: Any) -> dict[str, Any]:
        return self._json(self._http.post("/v1/subscriptions", json={"topic": topic, "endpoint_id": endpoint_id, **extra}))

    def update_subscription(self, subscription_id: str, **body: Any) -> dict[str, Any]:
        return self._json(self._http.patch(f"/v1/subscriptions/{subscription_id}", json=body))

    def delete_subscription(self, subscription_id: str) -> dict[str, Any]:
        return self._json(self._http.delete(f"/v1/subscriptions/{subscription_id}"))

    def register_push(self, kind: str, token: str, topics: list[str], credential_id: str | None = None, name: str | None = None) -> dict[str, Any]:
        """Register a device for push (kind "apns", "fcm" or "webpush") and subscribe it to 1-32 topics.

        One request, safe to repeat: the same token gets its endpoint back, and only missing
        subscriptions are added. Returns {"endpoint_id", "endpoint", "added_topics"}; keep
        endpoint_id for unregister_push. credential_id picks a BYO push credential.
        """
        extra = {k: v for k, v in (("credential_id", credential_id), ("name", name)) if v}
        endpoint = self.create_endpoint(kind, token, topics=list(dict.fromkeys(topics)), **extra)
        added = [s["topic"] for s in endpoint.get("subscriptions", []) if s.get("created")]
        return {"endpoint_id": endpoint["id"], "endpoint": endpoint, "added_topics": added}

    def unregister_push(self, endpoint_id: str) -> dict[str, Any]:
        """Stop push to a device: deletes the endpoint and its subscriptions."""
        return self.delete_endpoint(endpoint_id)
