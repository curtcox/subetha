"""What gateways share (subetha.gateway)."""

from __future__ import annotations

import http.client
import json
import threading

import httpx
import pytest

from subetha import Client
from subetha.gateway import (
    ConfigError,
    CursorStore,
    HttpRelayPort,
    RelaySeen,
    SubscriberStore,
    read_toml,
    relay_settings,
    run_gateway,
    serve_health,
    topic_tables,
    verify_signature,
)
from subetha.gateway.testing import post_delivery, sign_delivery

TOPIC = "@alice/doorbell"


def test_publish_sends_id_and_lxmf_from():
    seen = {}

    def handler(req):
        seen["req"] = req
        return httpx.Response(200, json=json.loads(req.content))

    port = HttpRelayPort("https://relay.test", "tk", client_factory=lambda: Client(
        "https://relay.test", token="tk", transport=httpx.MockTransport(handler)))
    port.start()
    out = port.publish(TOPIC, "Opened", title="Front door", id="01JD5A2Z3K8Q9V6X7W4T1R0S2M", extra={"lxmf_from": "a" * 32})
    body = json.loads(seen["req"].content)
    assert seen["req"].url.path == "/"
    assert body == {
        "topic": TOPIC, "message": "Opened", "title": "Front door",
        "id": "01JD5A2Z3K8Q9V6X7W4T1R0S2M", "lxmf_from": "a" * 32,
    }
    assert out == body
    port.stop()


def test_subscribe_delivers_from_thread_and_resumes_since():
    m1 = {"id": "01JD5A2Z3K8Q9V6X7W4T1R0S2M", "event": "message", "topic": TOPIC, "message": "one"}
    m2 = {"id": "01JD5A2Z3K8Q9V6X7W4T1R0S2N", "event": "message", "topic": TOPIC, "message": "two"}
    calls = []
    got = []
    done = threading.Event()

    def handler(req):
        calls.append(dict(req.url.params))
        msgs = [m1] if len(calls) == 1 else [m2]
        return httpx.Response(200, content=("\n".join(json.dumps(m) for m in msgs) + "\n").encode())

    def factory():
        c = Client("https://relay.test", transport=httpx.MockTransport(handler))
        c.sleep = lambda s: None
        return c

    def on_msg(msg):
        got.append(msg["message"])
        if len(got) == 2:
            done.set()

    port = HttpRelayPort("https://relay.test", client_factory=factory, error_backoff=0.01)
    port.start()
    port.subscribe(TOPIC, on_msg, since="01JD5A2Z3K8Q9V6X7W4T1R0S29")
    assert done.wait(5)
    port.stop()
    assert got[:2] == ["one", "two"]
    assert calls[0]["since"] == "01JD5A2Z3K8Q9V6X7W4T1R0S29"
    assert calls[1]["since"] == m1["id"]


def test_ack_posts_to_v1_ack():
    seen = {}

    def handler(req):
        seen["req"] = req
        return httpx.Response(200, json={"acked": True})

    port = HttpRelayPort("https://relay.test", "tk", client_factory=lambda: Client(
        "https://relay.test", token="tk", transport=httpx.MockTransport(handler)))
    port.start()
    port.ack(TOPIC, "01JD5A2Z3K8Q9V6X7W4T1R0S2M", via="lxmf")
    assert seen["req"].url.path == "/v1/ack"
    assert json.loads(seen["req"].content) == {"topic": TOPIC, "id": "01JD5A2Z3K8Q9V6X7W4T1R0S2M", "via": "lxmf"}
    port.stop()


def test_verify_signature():
    body = b'{"x":1}'
    signed = sign_delivery("s", body, t=1000)
    assert verify_signature("s", body, signed, now=1050)
    assert not verify_signature("s", body, signed, now=2000)
    assert not verify_signature("s", body, signed)  # long past
    assert not verify_signature("other", body, signed, now=1050)
    assert not verify_signature("s", body + b" ", signed, now=1050)
    assert not verify_signature("s", body, None)
    assert not verify_signature("", body, signed, now=1050)
    # While a secret is being changed the relay may send two signatures; either will do.
    assert verify_signature("s", body, f"t=1000,v1={'0' * 64},v1={signed.split('v1=')[1]}", now=1050)


@pytest.fixture
def gateway():
    got = []

    def deliver(name: str) -> None:
        if name == "down":
            raise RuntimeError("not connected")
        got.append(name)

    server = serve_health(0, lambda: {"ok": True}, "127.0.0.1", parse=lambda d: (d["name"],), deliver=deliver, deliver_secret="sec")
    yield server.server_address[1], got
    server.shutdown()


def request(port: int, method: str, path: str, headers: dict[str, str] | None = None) -> tuple[int, bytes]:
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c.putrequest(method, path)
    for k, v in (headers or {}).items():
        c.putheader(k, v)
    c.endheaders()
    r = c.getresponse()
    out = r.status, r.read()
    c.close()
    return out


def test_health_and_deliver(gateway):
    port, got = gateway
    status, body = request(port, "GET", "/health")
    assert status == 200 and json.loads(body) == {"ok": True}
    assert request(port, "GET", "/other")[0] == 404
    assert post_delivery(port, {"name": "a"}, None) == 401
    assert post_delivery(port, {"name": "a"}, "wrong") == 401
    assert got == []
    assert post_delivery(port, {"name": "a"}, "sec") == 204
    assert got == ["a"]
    assert post_delivery(port, {}, "sec") == 400
    assert post_delivery(port, {"name": "down"}, "sec") == 503  # the relay tries again
    # A malformed or oversized Content-Length is answered, rather than crashing the handler.
    assert request(port, "POST", "/deliver", {"Content-Length": "not-a-number"})[0] == 400
    assert request(port, "POST", "/deliver", {"Content-Length": str(65 * 1024)})[0] == 413


def test_deliver_is_off_without_a_secret():
    server = serve_health(0, lambda: {"ok": True}, "127.0.0.1", parse=lambda d: (), deliver=lambda: None)
    try:
        assert post_delivery(server.server_address[1], {}, "") == 404
    finally:
        server.shutdown()


def test_stores_survive_a_restart(tmp_path):
    p = tmp_path / "sub" / "state.json"
    s = SubscriberStore(p)
    assert s.add(TOPIC, "!ABCD") and not s.add(TOPIC, "!abcd")
    s.set_cursor(TOPIC, "01A")
    again = SubscriberStore(p)
    assert again.subscribers(TOPIC) == ["!abcd"] and again.is_subscribed(TOPIC, "!ABCD") and again.cursor(TOPIC) == "01A"
    assert again.remove(TOPIC, "!ABCD") and not again.remove(TOPIC, "!abcd")
    assert SubscriberStore(p).subscribers(TOPIC) == []

    c = CursorStore(tmp_path / "cursors.json")
    c.set_cursor(TOPIC, "01B")
    assert CursorStore(tmp_path / "cursors.json").cursor(TOPIC) == "01B"
    assert CursorStore(tmp_path / "none.json").cursor(TOPIC) is None


def test_stores_read_the_files_earlier_releases_wrote(tmp_path):
    p = tmp_path / "state.json"
    p.write_text(json.dumps({"version": 1, "topics": {TOPIC: {"subscribers": ["ab"], "cursor": "01A"}}}))
    assert SubscriberStore(p).subscribers(TOPIC) == ["ab"] and SubscriberStore(p).cursor(TOPIC) == "01A"
    p.write_text(json.dumps({"version": 1, "cursors": {TOPIC: "01B"}}))
    assert CursorStore(p).cursor(TOPIC) == "01B"


def test_seen_knows_where_a_message_came_from():
    seen = RelaySeen(capacity=2)
    seen.remember_origin("01a", "peer")
    msg = {"id": "01A", "from_net": "other"}
    assert seen.origin(msg, "from_net") == "peer"
    seen.forget_origin("01A")
    assert seen.origin(msg, "from_net") == "other"
    assert seen.origin({"id": "01A"}, "from_net") is None
    assert seen.accept(msg) and not seen.accept({"id": "01a"}) and seen.has("01a")
    for i in ("1", "2", "3"):
        seen.remember_origin(i, i)
    assert seen.origin({"id": "1"}, "x") is None and seen.origin({"id": "3"}, "x") == "3"


def test_relay_settings():
    assert relay_settings({}, {}) == {
        "relay_url": "https://subetha.us", "token": None, "health_port": None, "health_host": "0.0.0.0", "deliver_secret": None,
    }
    env = {"SUBETHA_TOKEN": "env", "MINE": "mine", "SUBETHA_DELIVER_SECRET": "ds"}
    assert relay_settings({}, env)["token"] == "env" and relay_settings({}, env)["deliver_secret"] == "ds"
    assert relay_settings({"token_env": "MINE"}, env)["token"] == "mine"
    assert relay_settings({"token_env": ""}, env)["token"] is None
    assert relay_settings({"token": "file", "deliver_secret": "file"}, env)["deliver_secret"] == "file"
    assert relay_settings({"relay_url": "https://r.test/", "health_port": 80}, {})["relay_url"] == "https://r.test"


@pytest.mark.parametrize("topics", ["x", ["x"], [{}], [{"topic": "Door bell"}], [{"topic": TOPIC}, {"topic": TOPIC}]])
def test_bad_topics(topics):
    with pytest.raises(ConfigError, match="topics"):
        list(topic_tables({"topics": topics}))


def test_unreadable_config(tmp_path):
    (tmp_path / "bad.toml").write_text("= nope")
    for name in ("missing.toml", "bad.toml"):
        with pytest.raises(ConfigError, match=name):
            read_toml(tmp_path / name)


def test_run_gateway_reports_a_bad_config(tmp_path, capsys):
    (tmp_path / "gw.toml").write_text('health_port = "x"')
    code = run_gateway(
        ["--config", str(tmp_path / "gw.toml")], prog="gw", description="", load_config=lambda p: relay_settings(read_toml(p)),
        make_bridge=lambda cfg: pytest.fail("started with a bad config"), parse=lambda d: (),
    )
    assert code == 2 and "config error" in capsys.readouterr().err
