import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_MESSAGE_BYTES } from "@subetha/sdk/protocol";
import { processJob } from "../src/delivery/consumer.ts";
import { signWebhook } from "../src/delivery/webhook.ts";
import { discordPayload, discordUrlProblem, maskDiscordUrl } from "../src/delivery/discord.ts";
import { telegramHtml } from "../src/delivery/telegram.ts";
import { matrixEventContent } from "../src/delivery/matrix.ts";
import { isValidMqttTopic } from "../src/delivery/mqtt.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap, publish } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

function stubProviders(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(BASE)) return realFetch(input, init);
    const req = input instanceof Request ? input : null;
    const i = req ? { method: req.method, headers: Object.fromEntries(req.headers), body: await req.text() } : init;
    calls.push({ url, init: i });
    return handler(url, i);
  });
  return calls;
}

async function json<T = Record<string, unknown>>(r: Response): Promise<T> {
  return (await r.json()) as T;
}

const DISCORD_URL = "https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

describe("later transports unit helpers", () => {
  it("validates and masks Discord webhook URLs and neutralizes mentions", () => {
    expect(discordUrlProblem(DISCORD_URL)).toBeNull();
    expect(discordUrlProblem(`${DISCORD_URL}?thread_id=987654321098765432`)).toBeNull();
    expect(discordUrlProblem("https://evil.example.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).not.toBeNull();
    expect(discordUrlProblem(`${DISCORD_URL}?foo=bar`)).not.toBeNull();
    expect(maskDiscordUrl(DISCORD_URL)).toBe("https://discord.com/api/webhooks/123456789012345678/…");
    expect(maskDiscordUrl(`${DISCORD_URL}?thread_id=987654321098765432`)).toBe("https://discord.com/api/webhooks/123456789012345678/…?thread_id=987654321098765432");

    const p = discordPayload("@alice/ops", {
      topic: "@alice/ops",
      title: "Disk full",
      message: "@everyone check /var",
      priority: 5,
      tags: ["ops", "disk"],
      click: "https://status.example.com/1",
      attachment: { name: "snap.png", url: "https://files.example.com/snap.png", type: "image/png" },
    });
    expect(p.allowed_mentions).toEqual({ parse: [] });
    const embed = (p.embeds as Record<string, unknown>[])[0]!;
    expect(embed.color).toBe(0xef4444);
    expect(embed.url).toBe("https://status.example.com/1");
    expect(embed.image).toEqual({ url: "https://files.example.com/snap.png" });
  });

  it("escapes Telegram and Matrix HTML payloads", () => {
    const tg = telegramHtml("@alice/sec", { topic: "@alice/sec", title: "<b>Alert</b>", message: "a < b & c", click: "https://ex.com/?x=1&y=2" });
    expect(tg).toContain("<b>&lt;b&gt;Alert&lt;/b&gt;</b>");
    expect(tg).toContain("a &lt; b &amp; c");
    expect(tg).toContain('href="https://ex.com/?x=1&amp;y=2"');

    const mxHigh = matrixEventContent("@alice/sec", { topic: "@alice/sec", title: "Urgent", message: "x < y", priority: 5 });
    expect(mxHigh.msgtype).toBe("m.text");
    expect(mxHigh.formatted_body).toContain("x &lt; y");
    const mxNorm = matrixEventContent("@alice/sec", { topic: "@alice/sec", message: "hello", priority: 3 });
    expect(mxNorm.msgtype).toBe("m.notice");
  });

  it("validates MQTT publish topics strictly", () => {
    expect(isValidMqttTopic("home/alerts/doorbell")).toBe(true);
    expect(isValidMqttTopic("home/+/doorbell")).toBe(false);
    expect(isValidMqttTopic("home/#")).toBe(false);
    expect(isValidMqttTopic(" home/a")).toBe(false);
    expect(isValidMqttTopic("")).toBe(false);
  });
});

describe("Discord transport", () => {
  it("creates, masks, plans, and delivers to a Discord webhook", async () => {
    const a = await bootstrap("disc", 1);
    await publish("@disc/alerts", "init", auth(a.token));

    const bad = await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "discord", address: "https://example.com/hook" }) });
    expect(bad.status).toBe(400);

    const ep = await json<{ id: string; address: string; verified: boolean }>(await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "discord", address: DISCORD_URL, name: "Ops channel" }),
    }));
    expect(ep.verified).toBe(true);
    expect(ep.address).toBe("https://discord.com/api/webhooks/123456789012345678/…");
    expect(ep.address).not.toContain("AbCdEf");

    const subRes = await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@disc/alerts", endpoint_id: ep.id }) });
    expect(subRes.status).toBe(201);
    const sub = await json<{ id: string }>(subRes);

    const dry = await json<{ plan: { transport: string; sku: string }[] }>(await publish("@disc/alerts", "test", auth(a.token, { "X-Dry-Run": "1" })));
    expect(dry.plan).toEqual([expect.objectContaining({ transport: "discord", sku: "deliver_discord" })]);

    const calls = stubProviders(() => new Response(null, { status: 204 }));
    const ref = await reserve(E, a.account_id, 20);
    const job: DeliveryJob = {
      topic: "@disc/alerts", owner: a.account_id,
      message: { topic: "@disc/alerts", id: "01JD0000000000000000000101", title: "Deploy", message: "@everyone v2 live", priority: 4 },
      sub: { id: sub.id, transport: "discord", endpoint: ep.id }, reservation: { ref, micros: 20 }, attempt: 0,
    };
    expect(await processJob(job, E)).toBe("delivered");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(DISCORD_URL);
    const sent = JSON.parse(calls[0]!.init.body as string) as { allowed_mentions: unknown; embeds: { title: string; color: number }[] };
    expect(sent.allowed_mentions).toEqual({ parse: [] });
    expect(sent.embeds[0]!.title).toBe("Deploy");
    expect(sent.embeds[0]!.color).toBe(0xf59e0b);

    // 404 from Discord is permanent and releases reservation.
    const ref2 = await reserve(E, a.account_id, 50);
    const balBefore = await balance(a.token);
    stubProviders(() => new Response("Unknown Webhook", { status: 404 }));
    expect(await processJob({ ...job, reservation: { ref: ref2, micros: 50 } }, E)).toBe("failed");
    expect(await balance(a.token)).toBe(balBefore + 50);
  });
});

describe("Telegram transport and inbound webhook", () => {
  const BOT_TOKEN = "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP";

  it("creates a BYO-token endpoint without leaking token, delivers, and handles inbound /start, /ack, and publish", async () => {
    const a = await bootstrap("tguser", 1);
    await publish("@tguser/inbox", "init", auth(a.token));

    const bad = await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "telegram", address: "not-a-chat" }) });
    expect(bad.status).toBe(400);

    const epRes = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token),
      body: JSON.stringify({ kind: "telegram", address: "-1009876543210", bot_token: BOT_TOKEN, name: "Alerts group" }),
    });
    expect(epRes.status).toBe(201);
    const ep = await json<{ id: string; verified: boolean; bot_token?: string }>(epRes);
    expect(ep.verified).toBe(true);
    expect(ep.bot_token).toBeUndefined();

    const list = await json<{ endpoints: Record<string, unknown>[] }>(await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) }));
    expect(JSON.stringify(list)).not.toContain(BOT_TOKEN);

    const sub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@tguser/inbox", endpoint_id: ep.id }),
    }));

    // Outbound delivery via BYO bot_token
    const calls = stubProviders(() => Response.json({ ok: true, result: { message_id: 42 } }));
    const ref = await reserve(E, a.account_id, 20);
    const job: DeliveryJob = {
      topic: "@tguser/inbox", owner: a.account_id,
      message: { topic: "@tguser/inbox", id: "01JD0000000000000000000201", title: "Hi", message: "2 < 3" },
      sub: { id: sub.id, transport: "telegram", endpoint: ep.id }, reservation: { ref, micros: 20 }, attempt: 0,
    };
    expect(await processJob(job, E)).toBe("delivered");
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    const body = JSON.parse(calls[0]!.init.body as string) as { chat_id: string; text: string; parse_mode: string };
    expect(body.chat_id).toBe("-1009876543210");
    expect(body.parse_mode).toBe("HTML");
    expect(body.text).toContain("2 &lt; 3");

    // Configure inbound_topic via PATCH /v1/endpoints/:id
    const patched = await SELF.fetch(`${BASE}/v1/endpoints/${ep.id}`, {
      method: "PATCH", headers: auth(a.token), body: JSON.stringify({ inbound_topic: "@tguser/inbox" }),
    });
    expect(patched.status).toBe(200);
    expect((await json<{ inbound_topic: string }>(patched)).inbound_topic).toBe("@tguser/inbox");

    // Inbound webhook: missing secret -> 401
    const origSecret = E.TELEGRAM_WEBHOOK_SECRET;
    const origBot = E.TELEGRAM_BOT_TOKEN;
    E.TELEGRAM_WEBHOOK_SECRET = "tg-secret-xyz";
    E.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
    try {
      const unauth = await SELF.fetch(`${BASE}/v1/hooks/telegram`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: -1009876543210 }, text: "hello" } }),
      });
      expect(unauth.status).toBe(401);

      // /start replies with chat id
      const startCalls = stubProviders(() => Response.json({ ok: true, result: { message_id: 99 } }));
      const startRes = await SELF.fetch(`${BASE}/v1/hooks/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret-xyz" },
        body: JSON.stringify({ update_id: 2, message: { message_id: 2, chat: { id: 55512345 }, text: "/start" } }),
      });
      expect(startRes.status).toBe(200);
      expect(startCalls).toHaveLength(1);
      expect(startCalls[0]!.init.body as string).toContain("55512345");

      // Publish a message, then ack it via Telegram /ack <id>
      const pub = await json<{ id: string }>(await publish("@tguser/inbox", "alarm!", auth(a.token)));
      const ackRes = await SELF.fetch(`${BASE}/v1/hooks/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret-xyz" },
        body: JSON.stringify({ update_id: 3, message: { message_id: 3, chat: { id: -1009876543210 }, text: `/ack ${pub.id}` } }),
      });
      expect(ackRes.status).toBe(200);
      const trace = await json<{ acked_at: number | null; delivery: { state: string } }>(await SELF.fetch(`${BASE}/v1/traces/${pub.id}?topic=@tguser/inbox`, { headers: auth(a.token) }));
      expect(trace.acked_at).not.toBeNull();
      expect(trace.delivery.state).toBe("acknowledged");

      // Inbound message publishes to inbound_topic and bills inbound_telegram
      const balBefore = await balance(a.token);
      const prefix = "t" + "🙂".repeat(Math.floor((MAX_MESSAGE_BYTES - 1) / 4));
      const inRes = await SELF.fetch(`${BASE}/v1/hooks/telegram`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret-xyz" },
        body: JSON.stringify({ update_id: 4, message: { message_id: 4, chat: { id: -1009876543210 }, from: { username: "curt" }, text: prefix + "🙂after the limit" } }),
      });
      expect(inRes.status).toBe(200);
      expect(await balance(a.token)).toBeLessThan(balBefore);

      const poll = await SELF.fetch(`${BASE}/@tguser/inbox/json?poll=1`, { headers: auth(a.token) });
      const lines = (await poll.text()).trim().split("\n").map((l) => JSON.parse(l) as { message?: string; telegram_from?: string; tags?: string[] });
      expect(lines).toContainEqual(expect.objectContaining({ message: prefix, telegram_from: "@curt", tags: ["telegram"] }));
    } finally {
      E.TELEGRAM_WEBHOOK_SECRET = origSecret;
      E.TELEGRAM_BOT_TOKEN = origBot;
    }
  });
});

describe("Matrix transport", () => {
  it("validates room id & homeserver SSRF, masks token, and PUTs with deterministic txnId", async () => {
    const a = await bootstrap("mxuser", 1);
    await publish("@mxuser/ops", "init", auth(a.token));

    // Rejects private/localhost homeserver (SSRF protection)
    const ssrf = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token),
      body: JSON.stringify({ kind: "matrix", address: "!abc123:matrix.org", homeserver: "https://127.0.0.1", access_token: "syt_secret_token_12345" }),
    });
    expect(ssrf.status).toBe(400);

    // Rejects invalid room id
    const badRoom = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token),
      body: JSON.stringify({ kind: "matrix", address: "#alias:matrix.org" }),
    });
    expect(badRoom.status).toBe(400);

    const ep = await json<{ id: string; homeserver: string; access_token?: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token),
      body: JSON.stringify({ kind: "matrix", address: "!room42:matrix.example.org", homeserver: "https://matrix.example.org", access_token: "syt_secret_token_12345" }),
    }));
    expect(ep.homeserver).toBe("https://matrix.example.org");
    expect(ep.access_token).toBeUndefined();

    const sub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, {
      method: "POST", headers: auth(a.token),
      body: JSON.stringify({ topic: "@mxuser/ops", endpoint_id: ep.id }),
    }));

    const calls = stubProviders(() => Response.json({ event_id: "$evt_1" }));
    const ref = await reserve(E, a.account_id, 20);
    const job: DeliveryJob = {
      topic: "@mxuser/ops", owner: a.account_id,
      message: { topic: "@mxuser/ops", id: "01JD0000000000000000000301", title: "Backup", message: "Done" },
      sub: { id: sub.id, transport: "matrix", endpoint: ep.id }, reservation: { ref, micros: 20 }, attempt: 0,
    };
    expect(await processJob(job, E)).toBe("delivered");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url).toBe(`https://matrix.example.org/_matrix/client/v3/rooms/!room42%3Amatrix.example.org/send/m.room.message/subetha-01JD0000000000000000000301-${sub.id}`);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer syt_secret_token_12345");
  });
});

describe("MQTT and Meshtastic gateway transports", () => {
  it("validates, stores options, and sends HMAC-signed /deliver jobs to MQTT and Meshtastic gateways", async () => {
    const a = await bootstrap("gwuser", 1);
    await publish("@gwuser/sensors", "init", auth(a.token));

    // MQTT validation
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "mqtt", address: "sensors/+/temp" }) })).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "mqtt", address: "sensors/temp", qos: 3 }) })).status).toBe(400);

    const mqttEp = await json<{ id: string; qos: number; retain: boolean }>(await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "mqtt", address: "home/sensors/temp", qos: 2, retain: true }),
    }));
    expect(mqttEp.qos).toBe(2);
    expect(mqttEp.retain).toBe(true);

    // Meshtastic validation (normalizes node id to lowercase; supports channel:0..7)
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "meshtastic", address: "channel:8" }) })).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "meshtastic", address: "!short" }) })).status).toBe(400);

    const meshEp = await json<{ id: string; address: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "meshtastic", address: "!A1B2C3D4" }),
    }));
    expect(meshEp.address).toBe("!a1b2c3d4");

    const meshChan = await json<{ id: string; address: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "meshtastic", address: "channel:0" }),
    }));
    expect(meshChan.address).toBe("channel:0");

    // Subscribe both and check dry-run plan + policy deny
    const mqttSub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@gwuser/sensors", endpoint_id: mqttEp.id }) }));
    const meshSub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@gwuser/sensors", endpoint_id: meshEp.id }) }));
    const dry = await json<{ plan: { transport: string; sku: string }[] }>(await publish("@gwuser/sensors", "22C", auth(a.token, { "X-Dry-Run": "1" })));
    expect(dry.plan.map((d) => d.transport).sort()).toEqual(["meshtastic", "mqtt"]);

    const dryDeny = await json<{ plan: { transport: string }[] }>(await publish("@gwuser/sensors", "22C", auth(a.token, { "X-Dry-Run": "1", "X-Deny": "meshtastic" })));
    expect(dryDeny.plan.map((d) => d.transport)).toEqual(["mqtt"]);

    // Outbound signed gateway POSTs
    const origMqttUrl = E.MQTT_GATEWAY_URL, origMqttSec = E.MQTT_GATEWAY_SECRET;
    const origMeshUrl = E.MESHTASTIC_GATEWAY_URL, origMeshSec = E.MESHTASTIC_GATEWAY_SECRET;
    E.MQTT_GATEWAY_URL = "https://mqtt-gw.example.com";
    E.MQTT_GATEWAY_SECRET = "mqtt-gw-sec";
    E.MESHTASTIC_GATEWAY_URL = "https://mesh-gw.example.com";
    E.MESHTASTIC_GATEWAY_SECRET = "mesh-gw-sec";
    try {
      const calls = stubProviders(() => Response.json({ ok: true }));
      const ref1 = await reserve(E, a.account_id, 50);
      expect(await processJob({
        topic: "@gwuser/sensors", owner: a.account_id,
        message: { topic: "@gwuser/sensors", id: "01JD0000000000000000000401", message: "22C" },
        sub: { id: mqttSub.id, transport: "mqtt", endpoint: mqttEp.id }, reservation: { ref: ref1, micros: 50 }, attempt: 0,
      }, E)).toBe("delivered");
      expect(calls[0]!.url).toBe("https://mqtt-gw.example.com/deliver");
      const sig1 = (calls[0]!.init.headers as Record<string, string>)["x-subetha-signature"]!;
      const t1 = Number(/t=(\d+)/.exec(sig1)![1]!);
      expect(sig1).toBe(await signWebhook("mqtt-gw-sec", calls[0]!.init.body as string, t1));
      expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ mqtt_topic: "home/sensors/temp", qos: 2, retain: true });

      const ref2 = await reserve(E, a.account_id, 50);
      expect(await processJob({
        topic: "@gwuser/sensors", owner: a.account_id,
        message: { topic: "@gwuser/sensors", id: "01JD0000000000000000000402", message: "22C" },
        sub: { id: meshSub.id, transport: "meshtastic", endpoint: meshEp.id }, reservation: { ref: ref2, micros: 50 }, attempt: 0,
      }, E)).toBe("delivered");
      expect(calls[1]!.url).toBe("https://mesh-gw.example.com/deliver");
      const sig2 = (calls[1]!.init.headers as Record<string, string>)["x-subetha-signature"]!;
      const t2 = Number(/t=(\d+)/.exec(sig2)![1]!);
      expect(sig2).toBe(await signWebhook("mesh-gw-sec", calls[1]!.init.body as string, t2));
      expect(JSON.parse(calls[1]!.init.body as string)).toMatchObject({ destination: "!a1b2c3d4", topic: "@gwuser/sensors" });

      // /v1/status reflects all 5 new transports
      const status = await json<{ transports: Record<string, boolean> }>(await SELF.fetch(`${BASE}/v1/status`));
      expect(status.transports).toMatchObject({ discord: true, mqtt: true, meshtastic: true });
      expect(typeof status.transports.telegram).toBe("boolean");
      expect(typeof status.transports.matrix).toBe("boolean");
    } finally {
      E.MQTT_GATEWAY_URL = origMqttUrl;
      E.MQTT_GATEWAY_SECRET = origMqttSec;
      E.MESHTASTIC_GATEWAY_URL = origMeshUrl;
      E.MESHTASTIC_GATEWAY_SECRET = origMeshSec;
    }
  });
});
