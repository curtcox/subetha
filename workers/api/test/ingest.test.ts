// device-based-auth STATUS B17 VX4(b): webhooks from vendors, verified and republished as thin
// events on the owner's topic.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/crypto.ts";
import { signStandardWebhook } from "../src/vendor/devicebasedauth/standard-webhooks.js";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

async function source(token: string, body: Record<string, unknown>) {
  const r = await SELF.fetch(`${BASE}/v1/ingest-sources`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, string> };
}

async function recent(token: string, topic: string) {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  return (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { title?: string; message?: string; tags?: string[] });
}

describe("ingest", () => {
  it("verifies a Standard Webhooks delivery and republishes a thin event once", async () => {
    const a = await bootstrap("ingesta", 1);
    await publish("@ingesta/events", "init", auth(a.token));
    const src = await source(a.token, { provider: "standard", topic: "@ingesta/events", name: "billing" });
    expect(src.status).toBe(201);
    expect(src.body.secret).toMatch(/^whsec_/);
    expect(src.body.url).toMatch(new RegExp(`/v1/ingest/standard/${src.body.id}$`));
    const body = JSON.stringify({ type: "invoice.paid", id: "evt_1", data: { id: "inv_9", object: "invoice", amount: 1200, customer_email: "x@example.com" } });
    const headers = await signStandardWebhook({ secret: src.body.secret!, id: "msg_1", timestamp: Math.floor(Date.now() / 1000), body });
    const first = await SELF.fetch(src.body.url!, { method: "POST", headers, body });
    expect(first.status).toBe(202);
    const { id: messageId } = (await first.clone().json()) as { id: string | null };
    const again = await SELF.fetch(src.body.url!, { method: "POST", headers, body });
    expect(again.status).toBeLessThan(300);
    const events = (await recent(a.token, "@ingesta/events")).filter((m) => m.tags?.includes("ingest"));
    expect(events).toHaveLength(1);
    expect(events[0]!.title).toBe("standard.invoice.paid");
    expect(events[0]!.tags).toEqual(["ingest", "standard", "invoice.paid"]);
    expect(messageId).toBeTruthy();
    expect(messageId).toBe((events[0] as { id?: string }).id);
    const thin = JSON.parse(events[0]!.message!) as Record<string, string>;
    expect(thin).toMatchObject({ provider: "standard", id: "evt_1", data_id: "inv_9", delivery: "msg_1" });
    // Only ids and a few fields travel, never the payload.
    expect(events[0]!.message).not.toContain("customer_email");
    const listed = await (await SELF.fetch(`${BASE}/v1/ingest-sources`, { headers: auth(a.token) })).text();
    expect(listed).not.toContain(src.body.secret!);
  });

  it("refuses bad signatures, stale deliveries and unknown sources alike", async () => {
    const a = await bootstrap("ingestb", 1);
    await publish("@ingestb/events", "init", auth(a.token));
    const src = await source(a.token, { provider: "standard", topic: "@ingestb/events" });
    const body = "{\"type\":\"x\"}";
    const stale = await signStandardWebhook({ secret: src.body.secret!, id: "m", timestamp: Math.floor(Date.now() / 1000) - 3600, body });
    expect((await SELF.fetch(src.body.url!, { method: "POST", headers: stale, body })).status).toBe(401);
    const good = await signStandardWebhook({ secret: src.body.secret!, id: "m", timestamp: Math.floor(Date.now() / 1000), body });
    expect((await SELF.fetch(src.body.url!, { method: "POST", headers: good, body: body + " " })).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/ingest/standard/ing_nope`, { method: "POST", headers: good, body })).status).toBe(401);
    expect((await SELF.fetch(src.body.url!.replace("/standard/", "/github/"), { method: "POST", headers: good, body })).status).toBe(401);
  });

  it("verifies GitHub's X-Hub-Signature-256, answers pings, and keeps the old secret through one rotation", async () => {
    const a = await bootstrap("ingestc", 1);
    await publish("@ingestc/gh", "init", auth(a.token));
    const src = await source(a.token, { provider: "github", topic: "@ingestc/gh" });
    expect(src.body.secret).toMatch(/^[0-9a-f]{64}$/);
    const send = async (secret: string, event: string, payload: unknown, delivery: string) => {
      const body = JSON.stringify(payload);
      return SELF.fetch(src.body.url!, { method: "POST", body, headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${await hmacSha256Hex(secret, body)}` } });
    };
    expect(await (await send(src.body.secret!, "ping", { zen: "hi" }, "d0")).json()).toMatchObject({ ping: true });
    expect((await send(src.body.secret!, "push", { ref: "refs/heads/main", after: "abc", repository: { id: 712345678, full_name: "acme/site" }, sender: { id: 9 } }, "d1")).status).toBe(202);
    expect((await send("wrong-secret-0123456789", "push", {}, "d2")).status).toBe(401);
    const rotated = (await (await SELF.fetch(`${BASE}/v1/ingest-sources/${src.body.id}/secret`, { method: "POST", headers: auth(a.token), body: "{}" })).json()) as { secret: string };
    expect((await send(src.body.secret!, "issues", { action: "opened", repository: { id: 712345678 } }, "d3")).status).toBe(202);
    expect((await send(rotated.secret, "issues", { action: "closed", repository: { id: 712345678 } }, "d4")).status).toBe(202);
    const titles = (await recent(a.token, "@ingestc/gh")).filter((m) => m.tags?.includes("github")).map((m) => m.title);
    expect(titles).toEqual(["github.push", "github.issues.opened", "github.issues.closed"]);
  });

  it("needs a topic the account owns, the vendor's own secret for Anthropic and OpenAI, and deletes", async () => {
    const a = await bootstrap("ingestd", 1);
    const b = await bootstrap("ingeste", 1);
    await publish("@ingestd/t", "init", auth(a.token));
    expect((await source(b.token, { provider: "standard", topic: "@ingestd/t" })).status).toBe(403);
    expect((await source(a.token, { provider: "openai", topic: "@ingestd/t" })).status).toBe(400);
    const oa = await source(a.token, { provider: "openai", topic: "@ingestd/t", secret: "whsec_dGVzdC1vbmx5LW9sZC1zZWNyZXQtMDEyMzQ1Njc4OWFi" });
    expect(oa.status).toBe(201);
    expect(oa.body.secret).toBeUndefined();
    expect((await source(a.token, { provider: "slack", topic: "@ingestd/t" })).status).toBe(400);
    const del = await SELF.fetch(`${BASE}/v1/ingest-sources/${oa.body.id}`, { method: "DELETE", headers: auth(b.token) });
    expect(del.status).toBe(404);
    expect((await SELF.fetch(`${BASE}/v1/ingest-sources/${oa.body.id}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
  });
});
