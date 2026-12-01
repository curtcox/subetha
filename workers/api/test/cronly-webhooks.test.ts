import { env, SELF } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import { signWebhook, webhookRequest } from "../src/delivery/webhook.ts";
import { cronlyEndpointProblem, cronlyTransportUrl } from "../src/delivery/cronly-webhooks.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";
const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());
const secret = `ses_cronly_${"a".repeat(43)}`;
const address = "https://cronly.org/hook/tk_payload.signature";
async function create(token: string, body: Record<string, unknown>) {
  const r = await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
it("accepts the Cronly preset only with a fixed-origin hook and its write-only trigger secret", async () => {
  const a = await bootstrap("cronpreset", 1);
  const endpoint = { kind: "webhook", format: "cronly", address, secret };
  const ep = await create(a.token, endpoint); expect(ep.status).toBe(201);
  expect(ep.body).toMatchObject({ format: "cronly", verified: true, address: "https://cronly.org/hook/…" });
  expect(ep.body.secret).toBeUndefined();
  const listing = await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) })).text();
  expect(listing).not.toContain(secret); expect(listing).not.toContain("payload.signature");
  for (const patch of [{ address: "https://evil.test/hook/tk_payload.signature" }, { address: "https://cronly.org:8443/hook/tk_payload.signature" }, { address: `${address}?x=y` }, { address: `${address}#x` }, { address: "https://a@cronly.org/hook/tk_payload.signature" }, { address: "https://cronly.org/api/jobs" }, { secret: "" }, { secret: `${secret}\n` }, { kind: "email", address: "x@example.com" }, { format: "json" }]) expect((await create(a.token, { ...endpoint, ...patch })).status).toBe(400);
});
it("sends the original signed envelope using the supplied secret within normal paid delivery", async () => {
  const a = await bootstrap("cronrelay", 1);
  await publish("@cronrelay/events", "init", auth(a.token));
  const ep = await create(a.token, { kind: "webhook", format: "cronly", address, secret });
  const sub = await (await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@cronrelay/events", endpoint_id: ep.body.id }) })).json() as { id: string };
  const msg = await (await publish("@cronrelay/events", "original-jws", auth(a.token))).json() as { id: string };
  const message = { topic: "@cronrelay/events", id: msg.id, message: "original-jws" };
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input).startsWith(BASE)) return realFetch(input, init);
    calls.push({ url: String(input), body: String(init.body), headers: init.headers as Record<string, string> }); return new Response("{}");
  });
  const job: DeliveryJob = { topic: message.topic, owner: a.account_id, message, sub: { id: sub.id, transport: "webhook", endpoint: String(ep.body.id) }, reservation: { ref: `dlv:${msg.id}:${sub.id}`, micros: 10_000 }, attempt: 0 };
  expect(await processJob(job, E)).toBe("delivered"); expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(address); expect(JSON.parse(calls[0]!.body)).toEqual(message);
  const t = Number(/^t=(\d+),/.exec(calls[0]!.headers["x-subetha-signature"]!)![1]);
  expect(calls[0]!.headers["x-subetha-signature"]).toBe(await signWebhook(secret, calls[0]!.body, t));
  expect((await webhookRequest(address, secret, message.topic, message, "cronly")).body).toBe(JSON.stringify(message));
});
it("maps only an explicit local preset to a separate exact HTTP loopback origin", () => {
  const local = { ...E, ENVIRONMENT: "local" as const, BASE_URL: "http://localhost:8787", LOCAL_CRONLY_ORIGIN: "http://localhost:8788" };
  expect(cronlyTransportUrl(address, local)).toBe("http://localhost:8788/hook/tk_payload.signature");
  expect(cronlyTransportUrl(address, { ...local, ENVIRONMENT: "production" })).toBe(address);
  expect(cronlyTransportUrl(address, { ...local, ENVIRONMENT: "staging" })).toBe(address);
  for (const origin of ["http://localhost:8787", "http://localhost:8788/", "http://evil.test:8788", "https://localhost:8788", "http://user@localhost:8788", "http://localhost:8788?x"]) expect(() => cronlyTransportUrl(address, { ...local, LOCAL_CRONLY_ORIGIN: origin })).toThrow();
  expect(() => cronlyTransportUrl("https://evil.test/hook/tk_x", local)).toThrow();
  expect(cronlyEndpointProblem(address, secret)).toBeNull();
});
