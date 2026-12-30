// "@me/…" in requests (^me-topic-requests): it is the caller's own handle, resolved before any scope,
// grant or ownership check, so what is stored and answered names the real topic.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateDeviceKey, signEnvelope } from "@subetha/sdk/protocol";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import type { Env } from "../src/types.ts";
import { main, type Config } from "../../../sdk/js/src/cli.ts";
import setupScript from "../../../docs/samples/cli/alert-setup.sh?raw";
import { DBA_ISSUER, dbaConnector, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
afterEach(() => vi.unstubAllGlobals());

interface Decision { action: string; resource?: string; request?: { body_sha256?: string } }
/** Stands in for DBA's online decision and for the provider that sends codes; keeps what each was asked. */
function outside() {
  const decisions: Decision[] = [], mail: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${DBA_ISSUER}/api/v1/authorize`) return realFetch(input, init);
    decisions.push(JSON.parse(String(init.body)) as Decision);
    return Response.json({ allow: true, code: "ok" });
  });
  const EMAIL = { send: async (m: { raw?: string | ReadableStream<Uint8Array> }) => {
    mail.push(typeof m.raw === "string" ? m.raw : m.raw ? await new Response(m.raw).text() : JSON.stringify(m));
    return { messageId: "m1" };
  } };
  return { decisions, mail, env: { DBA_API_KEY: "dba_k_me", EMAIL } as unknown as Partial<Env> };
}

const req = (path: string, init: RequestInit = {}, extra: Partial<Env> = {}) => app.request(`${BASE}${path}`, init, { ...E, ...extra } as Env, ctx);
const as = (token: string, method: string, body?: unknown): RequestInit => ({ method, headers: auth(token), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function deviceReq(device: DbaDevice, path: string, init: RequestInit = {}, extra: Partial<Env> = {}) {
  return req(path, { ...init, headers: { ...(await device.headers(init.method ?? "GET", `${BASE}${path}`)) } }, extra);
}
const topicPath = (t: string) => `/v1/topics/${encodeURIComponent(t)}`;

/** The --grant values of the script's `dba enroll` command. */
const enrollGrants = (script: string) => [...script.matchAll(/--grant '([^']+)'/g)].map((m) => JSON.parse(m[1]!) as { actions: string[]; resources: string[]; require?: unknown });

/** The `subetha …` commands of a shell script: continued lines joined, quotes and "$VARS" resolved. */
function commands(script: string, vars: Record<string, string>) {
  const lines = script.replace(/\\\n/g, " ").split("\n").filter((l) => !l.startsWith("#") && /(^|\()subetha /.test(l));
  return lines.map((line) => {
    const saveAs = /^([A-Z_]+)=\$\(/.exec(line)?.[1];
    const text = line.slice(line.search(/(^|\()subetha /)).replace(/^\(?subetha/, "").split(/ \| /)[0]!;
    const words = () => [...text.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? (m[2] ?? m[3]!).replace(/\$([A-Z_]+)/g, (_, v: string) => vars[v] ?? `$${v}`));
    return { saveAs, words };
  });
}

describe("@me/ topics in requests (^me-topic-requests)", () => {
  it("runs the documented alert setup script as it is written", async () => {
    const a = await bootstrap("mescript", 5);
    const out = outside();
    const device = await dbaDevice(await linkDba(a.account_id), {
      // The grants of the script's own enroll command; what costs money online needs a spend limit.
      grants: enrollGrants(setupScript).map((g) => ({ ...g, limits: { spend_usd_per_month: 5 } })),
      lifetimeS: 30 * 86_400,
    });
    const vars: Record<string, string> = {};
    const ran: string[] = [];
    let secret = "";
    for (const { saveAs, words } of commands(setupScript, vars)) {
      const argv = words(), printed: string[] = [], errors: string[] = [];
      const code = await main(argv, {
        out: (s: string) => printed.push(s), err: (s: string) => errors.push(s),
        env: { SUBETHA_URL: BASE }, readConfig: async () => ({}) as Config, writeConfig: async () => {},
        dbaHeaders: (method: string, url: string) => device.headers(method, url),
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => app.request(String(input), init, { ...E, ...out.env } as Env, ctx)) as typeof fetch,
      }, async () => "");
      expect(errors.join("\n"), argv.join(" ")).not.toMatch(/forbidden|invalid/i);
      expect(code, `${argv.join(" ")}: ${errors.join("\n")}`).toBe(0);
      ran.push(argv.slice(0, 2).join(" "));
      if (saveAs) vars[saveAs] = (JSON.parse(printed.at(-1)!) as { id: string }).id;
      if (argv[0] === "endpoints" && argv[1] === "add") vars.VERIFICATION_CODE = /\b\d{6}\b/.exec(out.mail.at(-1)!)![0];
      if (argv[0] === "token") secret = printed.at(-1)!;
    }
    expect(ran).toEqual(["topics set", "topics set", "endpoints add", "endpoints verify", "subscriptions add", "token create", "pub @me/alerts", "trace @me/alerts"]);

    // The gated grant reaches DBA, which asks the owner; the relay never decides it alone.
    expect(out.decisions.map((d) => d.action)).toContain("subetha:tokens:write");
    expect(enrollGrants(setupScript).find((g) => g.actions.includes("subetha:tokens:write"))!.require).toBeDefined();

    // Everything stored names the real topic, and the token it made publishes to it by either name.
    const alerts = (await (await req(topicPath("@mescript/alerts"), as(a.token, "GET"))).json()) as { name: string; policy: { dead_letter: string } };
    expect(alerts).toMatchObject({ name: "@mescript/alerts", policy: { dead_letter: "@mescript/alerts_dlq" } });
    const { tokens } = (await (await req("/v1/tokens", as(a.token, "GET"))).json()) as { tokens: { name: string; scopes: string[] }[] };
    expect(tokens.find((t) => t.name === "ci-alerts")!.scopes).toEqual(["publish:@mescript/alerts"]);
    for (const name of ["@me/alerts", "@mescript/alerts"]) {
      const sent = await req(`/${name}`, { method: "POST", headers: auth(secret), body: "hi" });
      expect(sent.status, name).toBe(200);
      expect(await sent.json()).toMatchObject({ topic: "@mescript/alerts" });
    }
    expect((await req("/@me/other", { method: "POST", headers: auth(secret), body: "hi" })).status).toBe(403);
  });

  it("asks DBA about the resource its grant names, with the digest of the body as it was sent", async () => {
    const a = await bootstrap("medigest", 5);
    const out = outside();
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:topics:setup", "subetha:routing:write"], resources: ["@me/ops"], limits: { spend_usd_per_month: 5 } }] });
    expect((await deviceReq(device, topicPath("@me/ops"), { method: "PUT", body: "{}" })).status).toBe(201);
    const body = JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/a", topics: ["@me/ops"] });
    const made = await deviceReq(device, "/v1/endpoints", { method: "POST", body }, out.env);
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ subscriptions: [{ topic: "@medigest/ops" }] });
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({ action: "subetha:routing:write", resource: "@me/ops", request: { body_sha256: await sha256Base64url(body) } });
    expect((await deviceReq(device, topicPath("@me/billing"), { method: "PUT", body: "{}" })).status).toBe(403);
  });

  it("means each caller's own account, on every route that takes a topic", async () => {
    const a = await bootstrap("mealice", 5), b = await bootstrap("mebob", 5);
    for (const [who, handle] of [[a, "mealice"], [b, "mebob"]] as const) {
      expect(await (await req(topicPath("@me/ops"), as(who.token, "PUT", {}))).json()).toMatchObject({ name: `@${handle}/ops`, owner: who.account_id });
    }
    await req(topicPath("@me/all"), as(a.token, "PUT", {}));
    const sent = (await (await req("/", as(a.token, "POST", { topic: "@me/ops", message: "one" }))).json()) as { id: string; topic: string };
    expect(sent.topic).toBe("@mealice/ops");
    const polled = async (token: string, path: string) => (await (await req(path, { headers: auth(token) })).text()).split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { topic: string }).topic);
    expect(await polled(a.token, "/@me/ops,@me/all/json?poll=1&since=all")).toEqual(["@mealice/ops"]);
    expect(await polled(b.token, "/@me/ops/json?poll=1&since=all")).toEqual([]);
    const status = async (path: string, init: RequestInit) => (await req(path, init)).status;
    expect(await status(`/v1/traces/${sent.id}?topic=@me/ops`, as(a.token, "GET"))).toBe(200);
    expect(await status(`/v1/traces/${sent.id}?topic=@me/ops`, as(b.token, "GET"))).toBe(404);
    expect(await status("/v1/ack", as(a.token, "POST", { topic: "@me/ops", id: sent.id }))).toBe(200);
    const forward = (await (await req("/v1/endpoints", as(a.token, "POST", { kind: "topic", address: "@me/all" }))).json()) as { id: string; address: string };
    expect(forward.address).toBe("@mealice/all");
    expect(await (await req("/v1/subscriptions", as(a.token, "POST", { topic: "@me/ops", endpoint_id: forward.id }))).json()).toMatchObject({ topic: "@mealice/ops" });
    expect(await status("/v1/keys?topic=@me/ops", as(a.token, "GET"))).toBe(200);
    expect(await status("/v1/transforms?topic=@me/ops", as(a.token, "GET"))).not.toBe(400);
    expect(await status(topicPath("@me/ops"), as(b.token, "DELETE"))).toBe(200);
    expect(await status(topicPath("@mealice/ops"), as(a.token, "GET"))).toBe(200);
  });

  it("works for a client connected over MCP", async () => {
    const a = await bootstrap("memcp", 5);
    const connector = await dbaConnector(await linkDba(a.account_id), { grants: [{ actions: ["subetha:topics:setup", "subetha:publish", "subetha:subscribe"], resources: ["@me/ops*"], limits: { spend_usd_per_month: 5 } }] });
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await req("/mcp", { method: "POST", headers: { ...auth(connector.token), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      return ((await r.json()) as { result: { isError: boolean; structuredContent?: unknown } }).result;
    };
    expect(await call("create_topic", { topic: "@me/ops" })).toMatchObject({ isError: false, structuredContent: { name: "@memcp/ops" } });
    expect(await call("publish", { topic: "@me/ops", message: "hi" })).toMatchObject({ isError: false, structuredContent: { topic: "@memcp/ops" } });
    expect((await call("publish", { topic: "@me/other", message: "hi" })).isError).toBe(true);
  });

  it("refuses it where it can't mean one account, or a signature covers the name", async () => {
    const a = await bootstrap("merefuse", 5);
    const anonymous = await req("/@me/ops", { method: "POST", body: "hi" });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ message: expect.stringContaining("@me/") });
    const signed = signEnvelope({ topic: "@me/ops", message: "hi", id: "01MAFSSCRGMGTQSM69Z7RSFRGF", time: Math.floor(Date.now() / 1000) }, await generateDeviceKey());
    const refused = await req("/", as(a.token, "POST", await signed));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_topic", message: expect.stringContaining("in full") });
    await E.DB.prepare("UPDATE accounts SET handle = NULL WHERE id = ?").bind(a.account_id).run();
    await E.CACHE.delete(`acct:${a.account_id}`);
    const none = await req(topicPath("@me/ops"), as(a.token, "PUT", {}));
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: "invalid_topic" });
  });
});
