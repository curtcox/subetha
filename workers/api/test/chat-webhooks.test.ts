// device-based-auth STATUS B17 VX11 `webhook` mode: Teams Workflows and Google Chat incoming
// webhooks as `webhook` endpoints with a `format`.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import { chatPayload, chatTransportUrl } from "../src/delivery/chat-webhooks.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

const GCHAT = "https://chat.googleapis.com/v1/spaces/AAAAxyz/messages?key=KEY123&token=TOKEN456";
const TEAMS = "https://default1234abcd.ab.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=1&sig=SECRETSIG";

async function create(token: string, body: Record<string, unknown>) {
  const r = await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

describe("chat webhook formats", () => {
  it("creates Teams and Google Chat endpoints without a signing secret and never shows the URL's secret", async () => {
    const a = await bootstrap("chatty", 1);
    for (const [format, address] of [["google_chat", GCHAT], ["teams", TEAMS]] as const) {
      const ep = await create(a.token, { kind: "webhook", format, address });
      expect(ep.status).toBe(201);
      expect(ep.body).toMatchObject({ kind: "webhook", format, verified: true });
      expect(ep.body.secret).toBeUndefined();
      expect(JSON.stringify(ep.body)).not.toMatch(/KEY123|TOKEN456|SECRETSIG/);
    }
    const list = await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) })).text();
    expect(list).not.toMatch(/KEY123|TOKEN456|SECRETSIG/);
  });

  it("refuses URLs that are not the chat service's own", async () => {
    const a = await bootstrap("chatbad", 1);
    expect((await create(a.token, { kind: "webhook", format: "google_chat", address: "https://evil.example/v1/spaces/x/messages" })).status).toBe(400);
    expect((await create(a.token, { kind: "webhook", format: "teams", address: "https://hooks.example.com/in" })).status).toBe(400);
    expect((await create(a.token, { kind: "webhook", format: "slack", address: GCHAT })).status).toBe(400);
    expect((await create(a.token, { kind: "email", format: "teams", address: "a@example.com" })).status).toBe(400);
  });

  it("delivers a Google Chat message with mentions and links neutralised", async () => {
    const a = await bootstrap("gchat", 1);
    await publish("@gchat/alerts", "init", auth(a.token));
    const ep = await create(a.token, { kind: "webhook", format: "google_chat", address: GCHAT });
    const sub = (await (await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@gchat/alerts", endpoint_id: ep.body.id }) })).json()) as { id: string };
    const msg = (await (await publish("@gchat/alerts", "hi <users/all> see [x](https://evil.example)", auth(a.token, { "X-Title": "Door" }))).json()) as { id: string };
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith(BASE)) return realFetch(input, init);
      calls.push({ url, body: String(init.body), headers: init.headers as Record<string, string> });
      return new Response("{}");
    });
    const job: DeliveryJob = { topic: "@gchat/alerts", owner: a.account_id, message: { topic: "@gchat/alerts", id: msg.id, message: "hi <users/all> see [x](https://evil.example)", title: "Door" }, sub: { id: sub.id, transport: "webhook", endpoint: String(ep.body.id) }, reservation: { ref: `dlv:${msg.id}:${sub.id}`, micros: 10_000 }, attempt: 0 };
    expect(await processJob(job, E)).toBe("delivered");
    expect(calls[0]!.url).toBe(GCHAT);
    expect(calls[0]!.headers["x-subetha-signature"]).toBeUndefined();
    const text = (JSON.parse(calls[0]!.body) as { text: string }).text;
    expect(text).toContain("*Door*");
    expect(text).not.toContain("<users/all>");
    expect(text).toContain("\\[x\\]\\(https://evil.example\\)");
  });

  it("builds a Teams Adaptive Card with an https click action only", () => {
    const card = chatPayload("teams", "@t/x", { topic: "@t/x", title: "T", message: "m", click: "https://ok.example/a" }) as { type: string; attachments: { contentType: string; content: { body: unknown[]; actions?: unknown[] } }[] };
    expect(card.type).toBe("message");
    expect(card.attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(card.attachments[0]!.content.actions).toHaveLength(1);
    const unsafe = chatPayload("teams", "@t/x", { topic: "@t/x", message: "m", click: "javascript:alert(1)" }) as { attachments: { content: { actions?: unknown[] } }[] };
    expect(unsafe.attachments[0]!.content.actions).toBeUndefined();
    const enc = chatPayload("google_chat", "@t/x", { topic: "@t/x", message: "secret", enc: { alg: "x", kid: "k" } } as never) as { text: string };
    expect(enc.text).not.toContain("secret");
  });
});

it("maps chat deliveries to a local fake receiver only in local mode, at a separate loopback origin", () => {
  const local = { ...E, ENVIRONMENT: "local" as const, BASE_URL: "http://localhost:8787", LOCAL_CHAT_ORIGIN: "http://localhost:9000" };
  expect(chatTransportUrl("google_chat", GCHAT, local)).toBe("http://localhost:9000/chat.googleapis.com/v1/spaces/AAAAxyz/messages?key=KEY123&token=TOKEN456");
  expect(chatTransportUrl("teams", TEAMS, local)).toBe(`http://localhost:9000/${new URL(TEAMS).host}${new URL(TEAMS).pathname}${new URL(TEAMS).search}`);
  for (const environment of ["production", "staging"] as const) expect(chatTransportUrl("google_chat", GCHAT, { ...local, ENVIRONMENT: environment })).toBe(GCHAT);
  expect(chatTransportUrl("google_chat", GCHAT, { ...local, LOCAL_CHAT_ORIGIN: undefined })).toBe(GCHAT);
  for (const origin of ["http://localhost:8787", "http://localhost:9000/", "http://evil.test:9000", "https://localhost:9000", "http://user@localhost:9000", "http://localhost:9000?x"]) expect(() => chatTransportUrl("google_chat", GCHAT, { ...local, LOCAL_CHAT_ORIGIN: origin })).toThrow();
  expect(() => chatTransportUrl("google_chat", "https://evil.test/v1/spaces/a/messages", local)).toThrow();
  expect(() => chatTransportUrl("teams", GCHAT, local)).toThrow();
});
