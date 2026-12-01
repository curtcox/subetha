// Idempotency-Key on billable POSTs outside publish (device-based-auth spec/conventions.md, B11 J8).
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";
import { runCron } from "../src/cron.ts";
import type { Env } from "../src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());
function stubOutbound(handler: () => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(BASE)) return realFetch(input, init);
    calls.push(url);
    return handler();
  });
  return calls;
}
const post = (token: string, path: string, body: unknown, key?: string) =>
  SELF.fetch(`${BASE}${path}`, { method: "POST", headers: auth(token, key ? { "idempotency-key": key } : {}), body: JSON.stringify(body) });

describe("Idempotency-Key (B11 J8)", () => {
  it("sends and charges one verification message per key, replaying the first response", async () => {
    const a = await bootstrap("idemep", 1);
    const calls = stubOutbound(() => new Response(JSON.stringify({ MessageId: "m-1" })));
    const before = await balance(a.token);
    const first = await post(a.token, "/v1/endpoints", { kind: "email", address: "idem@example.com" }, "create-1");
    expect(first.status).toBe(201);
    const charged = before - (await balance(a.token));
    expect(charged).toBeGreaterThan(0);
    const again = await post(a.token, "/v1/endpoints", { kind: "email", address: "idem@example.com" }, "create-1");
    expect(again.status).toBe(201);
    expect(again.headers.get("x-duplicate")).toBe("1");
    expect(await again.json()).toEqual(await first.json());
    expect(calls).toHaveLength(1);
    expect(before - (await balance(a.token))).toBe(charged);
    // Same key, different request: refused without effect.
    const other = await post(a.token, "/v1/endpoints", { kind: "email", address: "other@example.com" }, "create-1");
    expect(other.status).toBe(409);
    expect(calls).toHaveLength(1);
    // Keys are per account.
    const b = await bootstrap("idemep2", 1);
    expect((await post(b.token, "/v1/endpoints", { kind: "email", address: "idem2@example.com" }, "create-1")).status).toBe(201);
  });

  it("charges one endpoint test per key, does not keep refusals, and expires keys after a day", async () => {
    const a = await bootstrap("idemtest", 1);
    const ep = (await (await post(a.token, "/v1/endpoints", { kind: "webhook", address: "https://hooks.example.com/idem" })).json()) as { id: string };
    const calls = stubOutbound(() => new Response("ok"));
    const before = await balance(a.token);
    const first = await post(a.token, `/v1/endpoints/${ep.id}/test`, { title: "t" }, "test-1");
    expect(first.status).toBe(200);
    const price = ((await first.json()) as { charged_usd_micros: number }).charged_usd_micros;
    const again = await post(a.token, `/v1/endpoints/${ep.id}/test`, { title: "t" }, "test-1");
    expect(again.headers.get("x-duplicate")).toBe("1");
    expect(calls).toHaveLength(1);
    expect(before - (await balance(a.token))).toBe(price);
    // A refusal (unknown endpoint) is not stored: the key can be used for the corrected request.
    expect((await post(a.token, "/v1/endpoints/ep_missing/test", {}, "test-2")).status).toBe(404);
    expect((await post(a.token, `/v1/endpoints/${ep.id}/test`, {}, "test-2")).status).toBe(200);
    const e = env as unknown as Env;
    await runCron("17 3 * * *", e, Date.now() + 2 * 86_400_000);
    expect((await e.DB.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE account_id = ?").bind(a.account_id).first<{ n: number }>())!.n).toBe(0);
  });

  it("refuses oversized keys", async () => {
    const a = await bootstrap("idemlong", 1);
    expect((await post(a.token, "/v1/endpoints", { kind: "webhook", address: "https://hooks.example.com/x" }, "k".repeat(257))).status).toBe(400);
  });
});
