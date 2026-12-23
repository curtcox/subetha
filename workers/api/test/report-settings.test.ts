// GET and PUT /v1/reports/settings, and the MCP tools over them (^diag-device-setup): a topic's
// problem reports without touching the rest of its policy, and from a device only as the owner approves.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSealingKey, type SealingPublicJwk } from "@subetha/sdk/protocol";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaConnector, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { auth, balance, BASE, bootstrap, expectConforms } from "./helpers.ts";

const E = env as unknown as Env, KEY = { DBA_API_KEY: "dba_k_rep" };
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const realFetch = globalThis.fetch, SETTINGS = "/v1/reports/settings";
afterEach(() => vi.unstubAllGlobals());

type Asked = { action: string; resource?: string; request?: { method?: string; url?: string; body_sha256?: string } };
/** devicebasedauth.org, answering each question with the next answer, then yes. */
function dba(...answers: Record<string, unknown>[]) {
  const asked: Asked[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if ((input instanceof Request ? input.url : String(input)) !== `${DBA_ISSUER}/api/v1/authorize`) return realFetch(input, init);
    asked.push(JSON.parse(String(init.body)) as Asked);
    return Response.json(answers.shift() ?? { allow: true, code: "ok" });
  });
  return asked;
}
const pending = { allow: false, code: "gate_pending", gate_request: { id: "gr_1", status: "pending" } };
const req = (path: string, headers: Record<string, string>, init: RequestInit = {}, extra: Partial<Env> = KEY) => app.request(`${BASE}${path}`, { ...init, headers }, { ...E, ...extra } as Env, ctx);
const as = async (d: DbaDevice, path: string, init: RequestInit = {}, extra?: Partial<Env>) => req(path, await d.headers(init.method ?? "GET", `${BASE}${path}`), init, extra);
const put = (topic: string, reports: unknown) => ({ method: "PUT", body: JSON.stringify({ topic, reports }) });
const at = (topic: string) => `${SETTINGS}?topic=${encodeURIComponent(topic)}`;
const key = async () => (await generateSealingKey()).publicJwk;

async function setup(handle: string, actions = ["subetha:reports:setup"]) {
  const a = await bootstrap(handle, 5), account = await linkDba(a.account_id), own = auth(a.token);
  const grants = [{ actions, resources: ["@me/app*"], limits: { spend_usd_per_month: 2 }, require: { step_up: true } }];
  const policy = async (topic: string) => {
    const r = await req(`/v1/topics/${encodeURIComponent(topic)}`, own);
    return r.ok ? ((await r.json()) as { policy: Record<string, unknown> }).policy : null;
  };
  return { a, account, own, grants, policy, topic: `@${handle}/app-reports`, device: await dbaDevice(account, { grants }) };
}

describe("a topic's report settings, with a token", () => {
  it("changes nothing else in the policy, and turns off with null", async () => {
    const { own, policy, topic, a } = await setup("rsettok"), k = await key();
    await req(`/v1/topics/${encodeURIComponent(topic)}`, own, { method: "PUT", body: JSON.stringify({ policy: { retention_s: 60, allowed_readers: [a.account_id] } }) });
    expect(await (await req(at(topic), own)).json()).toEqual({ topic, reports: null });
    const on = await req(SETTINGS, own, put("@me/app-reports", { keys: [k], retention_days: 7 }));
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ topic, reports: { keys: [k], retention_days: 7 } });
    expect(await policy(topic)).toEqual({ retention_s: 60, allowed_readers: [a.account_id], reports: { keys: [k], retention_days: 7 } });
    expect((await req(SETTINGS, own, put(topic, null))).status).toBe(200);
    expect(await policy(topic)).toEqual({ retention_s: 60, allowed_readers: [a.account_id] });
  });

  it("creates the topic, and refuses what can't take reports", async () => {
    const { own, policy, topic } = await setup("rsetnew"), k = await key();
    expect((await req(SETTINGS, own, put(topic, null))).status).toBe(200);
    expect(await policy(topic)).toBeNull();
    expect((await req(SETTINGS, own, put(topic, { keys: [k] }))).status).toBe(201);
    for (const wrong of [undefined, {}, { keys: [] }, { keys: [{ ...k, d: "x" }] }, { keys: [{ ...k, x: k.y }] }, { keys: [k], days: 3 }, "yes"]) {
      expect((await req(SETTINGS, own, put(topic, wrong))).status, JSON.stringify(wrong)).toBe(400);
    }
    expect((await req(SETTINGS, own, { method: "PUT", body: "no" })).status).toBe(400);
    expect((await req(SETTINGS, own, put("", { keys: [k] }))).status).toBe(400);
    await req("/v1/topics/%40rsetnew%2Fopen", own, { method: "PUT", body: JSON.stringify({ policy: { public_read: true } }) });
    expect((await req(SETTINGS, own, put("@rsetnew/open", { keys: [k] }))).status).toBe(400);
  });

  it("is for the owner: not another account, a narrower token or nobody", async () => {
    const { own, policy, topic, a } = await setup("rsetown"), other = await bootstrap("rsetoth", 5), k = await key();
    await req(SETTINGS, own, put(topic, { keys: [k] }));
    const narrow = (await (await req("/v1/tokens", own, { method: "POST", body: JSON.stringify({ name: "n", scopes: [`subscribe:${topic}`, `publish:${topic}`] }) })).json()) as { token: string };
    for (const [who, status] of [[auth(other.token), 403], [auth(narrow.token), 403], [{}, 401]] as [Record<string, string>, number][]) {
      expect((await req(SETTINGS, who, put(topic, { keys: [await key()] }))).status).toBe(status);
      expect((await req(at(topic), who)).status).toBe(status);
    }
    expect(await policy(topic)).toEqual({ reports: { keys: [k] } });
    expect(a.account_id).not.toBe(other.account_id);
  });
});

describe("a topic's report settings, from a DBA device (^diag-device-setup)", () => {
  it("asks the owner each time, bound to the exact request, and changes nothing before the answer", async () => {
    const { device, policy, topic, a } = await setup("rsetdev"), k = await key(), asked = dba(pending);
    const body = put(topic, { keys: [k] });
    const wait = await as(device, SETTINGS, body);
    expect(wait.status).toBe(403);
    expect(await wait.json()).toMatchObject({ code: "gate_pending", gate_request: { id: "gr_1" } });
    expect(await policy(topic)).toBeNull();
    const done = await as(device, SETTINGS, body);
    expect(done.status).toBe(201);
    expect(Number(done.headers.get("x-cost-micros"))).toBeGreaterThan(0);
    expect(await policy(topic)).toEqual({ reports: { keys: [k] } });
    expect(asked).toHaveLength(2);
    for (const q of asked) expect(q).toMatchObject({ action: "subetha:reports:setup", resource: "@me/app-reports", request: { method: "PUT", url: `${BASE}${SETTINGS}`, body_sha256: await sha256Base64url(body.body) } });
    // Reading them, or asking for what is so already, bothers nobody and costs nothing.
    const left = await balance(a.token);
    expect(await (await as(device, at(topic))).json()).toEqual({ topic, reports: { keys: [k] } });
    expect((await as(device, SETTINGS, put(topic, { keys: [k], retention_days: 30 }))).status).toBe(200);
    expect(asked).toHaveLength(2);
    expect(await balance(a.token)).toEqual(left);
    // A new key, other limits and turning off are changes like the first.
    for (const next of [{ keys: [await key(), k] }, { keys: [k], retention_days: 7 }, null]) expect((await as(device, SETTINGS, put(topic, next))).status).toBe(200);
    expect(asked).toHaveLength(5);
    expect(await policy(topic)).toEqual({});
  });

  it("refuses without asking: outside the grant, another action, another account, a raised cap, no key of the relay's", async () => {
    const { own, device, account, policy, topic } = await setup("rsetno"), k = await key(), asked = dba();
    const refused = async (d: DbaDevice, t: string, reports: unknown, status = 403, extra?: Partial<Env>) => expect((await as(d, SETTINGS, put(t, reports), extra)).status).toBe(status);
    await refused(device, "@rsetno/billing", { keys: [k] });
    expect((await as(device, at("@rsetno/billing"))).status).toBe(403);
    await refused(await dbaDevice(account, { grants: [{ actions: ["subetha:topics:setup", "subetha:subscribe", "subetha:publish"], resources: ["@me/*"] }] }), topic, { keys: [k] });
    await refused((await setup("rsetno2")).device, topic, { keys: [k] });
    await refused(device, topic, { keys: [k], daily_cap_micros: 20_001 });
    await refused(device, topic, { keys: [k] }, 403, { DBA_API_KEY: undefined });
    expect(asked).toHaveLength(0);
    expect(await policy(topic)).toBeNull();
    // The cap the account chose stays the most a device may ask for.
    await req(SETTINGS, own, put(topic, { keys: [k], daily_cap_micros: 50_000 }));
    expect((await as(device, SETTINGS, put(topic, { keys: [k], daily_cap_micros: 50_000, retention_days: 9 }))).status).toBe(200);
    await refused(device, topic, { keys: [k], daily_cap_micros: 50_001 });
  });

  it("keeps the change out when the owner says no, and topics:setup still can't touch reports", async () => {
    const { own, device, account, policy, topic } = await setup("rsetdeny"), k = await key();
    dba({ allow: false, code: "gate_denied", reasons: ["gate_denied"] });
    const no = await as(device, SETTINGS, put(topic, { keys: [k] }));
    expect(no.status).toBe(403);
    expect(await policy(topic)).toBeNull();
    await req(SETTINGS, own, put(topic, { keys: [k] }));
    const topics = await dbaDevice(account, { grants: [{ actions: ["subetha:topics:setup"], resources: ["@me/*"] }] }), path = `/v1/topics/${encodeURIComponent(topic)}`;
    expect((await as(topics, path, { method: "PUT", body: JSON.stringify({ policy: { reports: { keys: [await key()] } } }) })).status).toBe(403);
    expect((await as(topics, path, { method: "PUT", body: JSON.stringify({ policy: { retention_s: 60 } }) })).status).toBe(200);
    expect(await policy(topic)).toEqual({ retention_s: 60, reports: { keys: [k] } });
  });

  it("works for a connected MCP client, which sees the tools only with the grant", async () => {
    const { own, account, grants, policy, topic } = await setup("rsetmcp"), k: SealingPublicJwk = await key(), asked = dba(pending);
    const rpc = async (headers: Record<string, string>, method: string, params: unknown = {}) =>
      ((await (await req("/mcp", { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result: Record<string, any> }).result;
    const names = async (h: Record<string, string>) => (await rpc(h, "tools/list")).tools.map((t: { name: string }) => t.name).filter((n: string) => n.includes("report"));
    const conn = auth((await dbaConnector(account, { grants })).token), plain = auth((await dbaConnector(account, { grants: [{ actions: ["subetha:topics:setup"], resources: ["@me/*"] }] })).token);
    expect(await names(conn)).toEqual(["get_report_settings", "set_report_settings"]);
    expect(await names(own)).toEqual(["get_report_settings", "set_report_settings"]);
    expect(await names(plain)).toEqual([]);
    const set = () => rpc(conn, "tools/call", { name: "set_report_settings", arguments: { topic, reports: { keys: [k] } } });
    const wait = await set();
    expect(wait.isError).toBe(true);
    expect(wait.content[0].text).toMatch(/gate_pending.*gr_1/s);
    const done = await set();
    await expectConforms("set_report_settings", done as never);
    expect(done).toMatchObject({ isError: false, structuredContent: { topic, reports: { keys: [k] } } });
    expect(asked[0]).toMatchObject({ action: "subetha:reports:setup", resource: "@me/app-reports" });
    expect(asked[0]!.request!.body_sha256).toBe(asked[1]!.request!.body_sha256);
    expect((await rpc(conn, "tools/call", { name: "get_report_settings", arguments: { topic } })).structuredContent).toEqual({ topic, reports: { keys: [k] } });
    expect((await rpc(plain, "tools/call", { name: "set_report_settings", arguments: { topic, reports: null } })).isError).toBe(true);
    expect(await policy(topic)).toEqual({ reports: { keys: [k] } });
  });
});
