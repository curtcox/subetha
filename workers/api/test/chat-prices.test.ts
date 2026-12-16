// Chat calls that change something are priced by the rows they write (TASKS.md ^price-rows-that-chat).
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap, price } from "./helpers.ts";

const e = env as unknown as Env;
const sources = import.meta.glob("../src/chat/*.ts", { query: "?raw", import: "default", eager: true } as never) as Record<string, string>;

describe("chat call prices", () => {
  it("charges each call for what it writes, under its own SKU", async () => {
    const a = await bootstrap("cprice", 1), b = await bootstrap("cpriceb", 1);
    let seen = new Set<string>();
    const call = async (who: typeof a, sku: string, method: string, path: string, body?: unknown, quantity = 1) => {
      const charges = async () => (await accountStub(e, who.account_id).entries(0, 1000)).filter((x) => x.kind === "charge" && x.ref.startsWith("chat:"));
      seen = new Set((await charges()).map((x) => x.ref));
      const raw = body instanceof Uint8Array;
      const r = await SELF.fetch(`${BASE}/v1/chat${path}`, { method, headers: auth(who.token, raw ? { "content-type": "image/png" } : { "content-type": "application/json" }), ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }) });
      expect(r.status, `${method} ${path}: ${await r.clone().text()}`).toBeLessThan(300);
      const fresh = (await charges()).filter((x) => !seen.has(x.ref));
      expect(fresh.map((x) => -x.amount), `${method} ${path}`).toEqual([price(sku) * quantity]);
      return r.json() as Promise<Record<string, unknown>>;
    };
    await call(a, "chat_workspace", "POST", "/workspaces", {});
    await call(a, "api_request", "GET", "/cprice");
    await call(a, "chat_setup", "POST", "/cprice/channels", { name: "ops" });
    const inv = await call(a, "chat_change", "POST", "/cprice/invites", { role: "member" });
    await call(a, "chat_setup", "POST", "/cprice/invites", { role: "member", max_uses: 1, credit_usd: 0.01 });
    await call(b, "chat_setup", "POST", "/cprice/join", { code: inv.code, handle: "bee" });
    await call(a, "chat_setup", "POST", "/cprice/dms", { members: ["bee"] });
    await call(a, "chat_change", "PUT", "/cprice/channels/ops/level", { level: "mute" });
    await call(a, "chat_change", "POST", "/cprice/channels/ops/members", { handle: "bee" });
    await call(a, "chat_change", "DELETE", "/cprice/channels/ops");
    const report = (await (await SELF.fetch(`${BASE}/v1/chat/cprice/channels`, { headers: auth(a.token) })).json()) as { channels: unknown[] };
    expect(report.channels).toHaveLength(1);
    await call(a, "chat_workspace", "DELETE", "/cprice");
  });

  it("names a price in every route that changes something", () => {
    const missing: string[] = [];
    for (const [file, src] of Object.entries(sources)) {
      for (const route of src.split(/\n {2}(?=app\.)/).filter((r) => /^app\.(post|put|patch|delete)\(.*async \(c\)/.test(r))) {
        // e2ee.ts's `member` charges; the one in routes.ts only checks membership.
        const unpriced = file.endsWith("/e2ee.ts") ? /await member\(c\)/ : /await (meter\(c, (id|p\.accountId), p\)|meterApiRequest\([^;]*"chat"\))/;
        if (unpriced.test(route.split("\n  });")[0]!)) missing.push(`${file}: ${route.split("\n")[0]}`);
      }
    }
    // The import is one request; each message it brings in is a publish of its own.
    expect(missing.filter((m) => !m.includes("/import"))).toEqual([]);
  });
});
