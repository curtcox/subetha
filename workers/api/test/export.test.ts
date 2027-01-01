import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { auth, BASE, bootstrap, call } from "./helpers.ts";
import { chatIt } from "./with-chat.ts";

describe("GET /v1/export (PRINCIPLES.md §3.1.1, §10.4)", () => {
  it("exports the whole account for free, redacts secrets, and rejects non-admin callers", async () => {
    const a = await bootstrap("expacct1", 1);

    // Create a topic, publish a retained message, add a webhook endpoint, subscription, token, ingest source.
    const pub = await SELF.fetch(`${BASE}/@expacct1/alerts`, { method: "POST", body: "hello export", headers: auth(a.token) });
    expect(pub.status).toBe(200);

    const epRes = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.test/exp" }),
    });
    expect(epRes.status).toBe(201);
    const ep = (await epRes.json()) as { id: string; secret?: string };
    expect(ep.secret).toBeTruthy();

    const subRes = await SELF.fetch(`${BASE}/v1/subscriptions`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ topic: "@expacct1/alerts", endpoint_id: ep.id }),
    });
    expect(subRes.status).toBe(201);

    const limitedRes = await SELF.fetch(`${BASE}/v1/tokens`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ name: "reader", scopes: ["subscribe:@expacct1/*"] }),
    });
    expect(limitedRes.status).toBe(201);
    const limited = (await limitedRes.json()) as { id: string; token: string };

    const ingRes = await SELF.fetch(`${BASE}/v1/ingest-sources`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ provider: "standard", topic: "@expacct1/alerts", name: "vendor" }),
    });
    expect(ingRes.status).toBe(201);
    const ing = (await ingRes.json()) as { id: string; secret?: string };
    expect(ing.secret).toBeTruthy();

    // Anonymous and non-admin tokens are refused.
    expect((await SELF.fetch(`${BASE}/v1/export`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/export`, { headers: auth(limited.token) })).status).toBe(403);

    // Admin export succeeds at zero cost even if we check balance before/after.
    const beforeBal = (await (await SELF.fetch(`${BASE}/v1/balance`, { headers: auth(a.token) })).json()) as { available_usd_micros: number };
    const res = await SELF.fetch(`${BASE}/v1/export`, { headers: auth(a.token) });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toContain('filename="subetha-export-expacct1.json"');
    const raw = await res.text();
    const body = JSON.parse(raw) as {
      version: number;
      exported_at: string;
      account: { id: string; handle: string };
      balance: { available_usd_micros: number };
      topics: { name: string }[];
      retained_messages: Record<string, { message: string }[]>;
      endpoints: { id: string; config: Record<string, unknown> }[];
      subscriptions: { endpoint_id: string }[];
      tokens: { id: string; name: string }[];
      ingest_sources: { id: string; name: string }[];
      audit_log: { action: string }[];
    };
    expect(body.version).toBe(1);
    expect(body.account).toMatchObject({ id: a.account_id, handle: "expacct1" });
    expect(body.topics.map((t) => t.name)).toContain("@expacct1/alerts");
    expect(body.retained_messages["@expacct1/alerts"]?.map((m) => m.message)).toContain("hello export");
    expect(body.endpoints.map((e) => e.id)).toContain(ep.id);
    expect(body.subscriptions.map((s) => s.endpoint_id)).toContain(ep.id);
    expect(body.tokens.map((t) => t.id)).toContain(limited.id);
    expect(body.ingest_sources.map((s) => s.id)).toContain(ing.id);

    // No secrets or token hashes leak into the export.
    expect(raw).not.toContain(ep.secret!);
    expect(raw).not.toContain(ing.secret!);
    expect(raw).not.toContain("secret_hash");
    expect(raw).not.toContain("verify_code_hash");

    // Exporting is free and recorded in the audit log.
    const afterBal = (await (await SELF.fetch(`${BASE}/v1/balance`, { headers: auth(a.token) })).json()) as { available_usd_micros: number };
    expect(afterBal.available_usd_micros).toBe(beforeBal.available_usd_micros);
    const audit = (await (await SELF.fetch(`${BASE}/v1/audit`, { headers: auth(a.token) })).json()) as { entries: { action: string }[] };
    expect(audit.entries.some((e) => e.action === "account.export")).toBe(true);
  });

  chatIt("gives a workspace's owner its rooms and own inbox, but not what other members were notified of", async () => {
    const owner = await bootstrap("expws", 5), ann = await bootstrap("expann", 5), ws = "/v1/chat/expws";
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const { code } = (await call(owner.token, "POST", `${ws}/invites`, {})).body;
    expect((await call(ann.token, "POST", `${ws}/join`, { code, handle: "ann", name: "Ann" })).status).toBe(201);
    expect((await call(owner.token, "POST", `${ws}/channels/general/messages`, { message: "hey @ann" })).status).toBe(200);
    expect((await call(ann.token, "POST", `${ws}/channels/general/messages`, { message: "hey @expws" })).status).toBe(200);

    const inboxOf = (handle: string) => `@expws/m-${handle}_inbox`;
    const read = async (token: string, handle: string) => await call(token, "GET", `/${inboxOf(handle)}/json?poll=1`);
    // Notifications reach an inbox just after the publish answers.
    await vi.waitFor(async () => {
      expect((await call(owner.token, "GET", `/v1/topics/${inboxOf("ann")}`)).status).toBe(200);
      const kept = (await call(owner.token, "GET", "/v1/export")).body.retained_messages;
      expect(kept[inboxOf("expws")]?.map((m: { message: string }) => m.message)).toEqual(["hey @expws"]);
    }, 5000);
    expect((await read(ann.token, "ann")).status).toBe(200);
    expect((await read(owner.token, "ann")).status).toBe(403);

    const { retained_messages: kept, topics } = (await call(owner.token, "GET", "/v1/export")).body;
    expect(kept["@expws/c_general"]).toHaveLength(2);
    expect(Object.keys(kept)).not.toContain(inboxOf("ann"));
    // The topic itself is listed: the owner pays for it.
    expect(topics.map((t: { name: string }) => t.name)).toContain(inboxOf("ann"));
  });
});
