import { env, SELF } from "cloudflare:test";
import { enrollDevice } from "./dba.ts";
import { describe, expect, it } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { deviceKeyFromSeed, hexDecode, MAX_MESSAGE_BYTES } from "@subetha/sdk/protocol";
import { SubEtha } from "@subetha/sdk";
import { handleInboundEmail, parseEmail, topicFromAddress } from "../src/email-inbound.ts";
import { meterRent } from "../src/cron.ts";
import type { Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap, publish } from "./helpers.ts";
import { hasChat } from "./with-chat.ts";

const E = env as unknown as Env;
const rpc = (token: string, method: string, params: Record<string, unknown> = {}, id = 1) =>
  SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });

describe("MCP server", () => {
  it("requires auth and advertises protected-resource metadata", async () => {
    const r = await SELF.fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    const meta = await (await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
    expect(meta).toMatchObject({ resource: expect.stringMatching(/\/mcp$/) });
  });

  it("initializes, lists tools, publishes, polls, estimates, and waits for messages", async () => {
    const a = await bootstrap("agent");
    const init = (await (await rpc(a.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as { result: { protocolVersion: string; capabilities: unknown } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect((await rpc(a.token, "notifications/initialized")).status).toBe(202);
    const tools = (await (await rpc(a.token, "tools/list")).json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name)).toEqual(["publish", "poll", "wait_for_message", "ask", "list_topics", "create_topic", "estimate_cost", "docs_search",
      "get_trace", "list_endpoints", "create_endpoint", "verify_endpoint", "update_endpoint", "delete_endpoint", "list_subscriptions", "create_subscription", "update_subscription", "delete_subscription", "list_tokens", "create_token", "revoke_token", "get_report_settings", "set_report_settings",
      ...(hasChat ? ["chat_workspace_quote", "chat_create_workspace", "chat_create_invite", "chat_create_channel",
      "chat_list_channels", "chat_members", "chat_invite", "chat_join", "chat_link", "chat_unlink", "chat_bridge_pair", "chat_bridge_status", "chat_profile", "chat_history", "chat_search", "chat_post", "chat_reply", "chat_react", "chat_follow", "chat_remind", "chat_run_command", "chat_wait_for_mention"] : [])]);

    const call = async (name: string, args: Record<string, unknown>) => ((await (await rpc(a.token, "tools/call", { name, arguments: args })).json()) as { result: { isError: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] } }).result;
    const pub = await call("publish", { topic: "@agent/inbox", message: "hello agent", priority: 4 });
    expect(pub.isError).toBe(false);
    expect(pub.structuredContent).toMatchObject({ message: "hello agent", priority: 4 });
    const polled = await call("poll", { topic: "@agent/inbox" });
    expect((polled.structuredContent.messages as unknown[]).length).toBe(1);
    const est = await call("estimate_cost", { topic: "@agent/inbox", deny: ["sms"], deadline_s: 60 });
    expect(est.structuredContent.estimate_usd_micros).toBeGreaterThan(0);
    expect((await call("list_topics", {})).structuredContent).toMatchObject({ topics: [{ name: "@agent/inbox" }] });

    const waiting = call("wait_for_message", { topic: "@agent/inbox", timeout_s: 5 });
    await new Promise((r) => setTimeout(r, 100));
    await publish("@agent/inbox", "while you waited", auth(a.token));
    const got = await waiting;
    expect((got.structuredContent.message as { message: string }).message).toBe("while you waited");

    const timedOut = await call("wait_for_message", { topic: "@agent/inbox", timeout_s: 1 });
    expect(timedOut.structuredContent).toEqual({ timeout: true });
    const bad = await call("publish", { topic: "nope", message: "x" });
    expect(bad.isError).toBe(true);

    // Path-scoped RFC 9728 metadata route and extended MCP publish fields.
    const meta = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(meta.status).toBe(200);
    expect(((await meta.json()) as { resource: string }).resource).toBe(`${BASE}/mcp`);

    const rich = await call("publish", { topic: "@agent/inbox", message: '{"x":1}', content_type: "application/json", hops: 2 });
    expect(rich.isError).toBe(false);
    expect(rich.structuredContent).toMatchObject({ content_type: "application/json", hops: 2 });
  });
});

describe("inbound email", () => {
  it("maps addresses to topics", () => {
    expect(topicFromAddress("alice.doorbell@in.subetha.us")).toBe("@alice/doorbell");
    expect(topicFromAddress("alice.Door_Bell@in.subetha.us")).toBe("@alice/Door_Bell");
    expect(topicFromAddress("t_abcdefghijklmnopqrstuvwxyz@in.subetha.us")).toBe("t_abcdefghijklmnopqrstuvwxyz");
    expect(topicFromAddress("nodot@in.subetha.us")).toBe("nodot"); // a global name
    expect(topicFromAddress("x@in.subetha.us")).toBeNull();
  });

  it("parses multipart, quoted-printable, and encoded subjects", () => {
    const raw = [
      "From: Bob <bob@example.com>", "Subject: =?UTF-8?B?w6l0w6kgYWxlcnQ=?=", "Content-Type: multipart/alternative; boundary=\"b1\"", "", "--b1",
      "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "Caf=C3=A9 door is open=", "ed.", "", "On Mon, Bob wrote:", "> old", "--b1",
      "Content-Type: text/html", "", "<p>html</p>", "--b1--", "",
    ].join("\r\n");
    expect(parseEmail(raw)).toEqual({ subject: "été alert", from: "Bob <bob@example.com>", text: "Café door is opened." });
  });

  it("publishes allowed senders' mail and rejects others", async () => {
    const a = await bootstrap("mailin", 1);
    await SELF.fetch(`${BASE}/v1/topics/@mailin/box`, { method: "PUT", headers: auth(a.token), body: JSON.stringify({ policy: { email_senders: ["bob@example.com"] } }) });
    const fake = (from: string, body = "hello by mail") => {
      const raw = `From: ${from}\r\nSubject: Hi\r\nMessage-ID: <${from}-${Math.random()}>\r\n\r\n${body}`;
      let rejected: string | null = null;
      return {
        msg: { from, to: "mailin.box@in.subetha.us", rawSize: new TextEncoder().encode(raw).length, raw: new Response(raw).body!, headers: new Headers({ "message-id": `<${Math.random()}>` }), setReject: (r: string) => { rejected = r; }, forward: async () => ({}), reply: async () => ({}) } as unknown as ForwardableEmailMessage,
        get rejected() { return rejected; },
      };
    };
    const ok = fake("bob@example.com");
    await handleInboundEmail(ok.msg, E);
    expect(ok.rejected).toBeNull();
    const poll = await SELF.fetch(`${BASE}/@mailin/box/json?poll=1`, { headers: auth(a.token) });
    expect(await poll.text()).toContain('"message":"hello by mail"');
    const prefix = "e" + "🙂".repeat(Math.floor((MAX_MESSAGE_BYTES - 1) / 4));
    const long = fake("bob@example.com", prefix + "🙂after the limit");
    await handleInboundEmail(long.msg, E);
    expect(long.rejected).toBeNull();
    const messages = await SELF.fetch(`${BASE}/@mailin/box/json?poll=1`, { headers: auth(a.token) });
    expect((await messages.text()).trim().split("\n").map((line) => JSON.parse(line).message)).toContain(prefix);
    const no = fake("mallory@example.com");
    await handleInboundEmail(no.msg, E);
    expect(no.rejected).toBe("sender not allowed for this topic");
  });
});

describe("devices", () => {
  it("enrolls through devicebasedauth.org and authenticates signed requests", async () => {
    const a = await bootstrap("devowner", 1);
    const key = await deviceKeyFromSeed(hexDecode("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb"));
    const enrolled = await enrollDevice(a.account_id, key, { name: "kitchen esp32", capabilities: ["ble"] });
    expect(enrolled.status).toBe(201);
    expect(((await enrolled.json()) as { id: string }).id).toBe(key.deviceId);

    const dev = new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, deviceKey: key, signRequests: true });
    const m = await dev.publish("@devowner/kitchen", "temp 21C", { sign: false });
    expect(m.message).toBe("temp 21C");
    expect((await dev.poll("@devowner/kitchen")).map((x) => x.message)).toEqual(["temp 21C"]);
    await expect(dev.createToken({ scopes: ["admin"] })).rejects.toMatchObject({ code: "forbidden" });

    // Replaying a captured signed request is refused.
    const { signRequest } = await import("@subetha/sdk");
    const url = `${BASE}/@devowner/kitchen/json?poll=1`;
    const h = await signRequest(key, "GET", url, new Uint8Array());
    expect((await SELF.fetch(url, { headers: h })).status).toBe(200);
    expect((await SELF.fetch(url, { headers: h })).status).toBe(401);

    // Tampering with the body breaks the signature.
    const forged = await SELF.fetch(`${BASE}/@devowner/kitchen`, { method: "POST", body: "x", headers: { "x-device-id": key.deviceId, "x-device-time": String(Math.floor(Date.now() / 1000)), "x-device-nonce": "n".repeat(16), "x-device-signature": "A".repeat(86) } });
    expect(forged.status).toBe(401);

    expect((await SELF.fetch(`${BASE}/v1/devices/${key.deviceId}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    await expect(dev.publish("@devowner/kitchen", "after revoke", { sign: false })).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("cron rent metering", () => {
  it("charges device/endpoint rent daily and freezes accounts that can't pay", async () => {
    const a = await bootstrap("renter", 1);
    const k1 = await deviceKeyFromSeed(new Uint8Array(32).fill(11));
    expect((await enrollDevice(a.account_id, k1)).status).toBe(201);
    const before = await balance(a.token);
    const devDay = Math.ceil(rentNanos(prices as unknown as PriceTable, "device_day", 1, "standard") / 1000);
    await meterRent(E, Date.UTC(2026, 5, 1));
    expect(await balance(a.token)).toBe(before - devDay);
    await meterRent(E, Date.UTC(2026, 5, 1)); // same day: idempotent
    expect(await balance(a.token)).toBe(before - devDay);

    const b = await bootstrap("deadbeat", 0);
    const k2 = await deviceKeyFromSeed(new Uint8Array(32).fill(12));
    expect((await enrollDevice(b.account_id, k2)).status).toBe(201);
    await meterRent(E, Date.UTC(2026, 5, 2));
    const row = await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(b.account_id).first<{ frozen_since: number }>();
    expect(row?.frozen_since).toBe(Date.UTC(2026, 5, 2));
    await meterRent(E, Date.UTC(2026, 6, 15));
    const dev = await E.DB.prepare("SELECT revoked_at FROM devices WHERE account_id = ?").bind(b.account_id).first<{ revoked_at: number | null }>();
    expect(dev?.revoked_at).not.toBeNull();
  });
});
