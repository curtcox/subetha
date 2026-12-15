// devicebasedauth.org B16 GO6 (its google_integration §10.1): Google Chat `app` mode. An endpoint
// posts into a Google Chat space as devicebasedauth.org's own Chat app, with a credential that
// allows only dba:chat:send on that space (bound by /subetha subscribe in the space).
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { DBA_ISSUER } from "./dba.ts";
import { fakeDba, owner } from "./fake-broker.ts";
import { auth, BASE } from "./helpers.ts";

const E = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());

const make = (token: string, body: unknown) => SELF.fetch(`${BASE}/v1/endpoints/app`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
const job = (topic: string, owner: string, endpoint: string, message: Record<string, unknown>): DeliveryJob =>
  ({ topic, owner, message: { topic, id: `m_${crypto.randomUUID()}`, ...message } as DeliveryJob["message"], sub: { id: `test_${endpoint}`, transport: "webhook", endpoint }, reservation: { ref: `dlv:${crypto.randomUUID()}`, micros: 10_000 }, attempt: 0 });

describe("Google Chat app mode (DBA B16 GO6)", () => {
  it("enrolls dba:chat:send on one space and posts the message through DBA's Chat app route", async () => {
    const broker = fakeDba({ answer: () => Response.json({ name: "spaces/AAAA1234/messages/m1", cost_microdollars: 20 }, { headers: { "DBA-Cost-Microdollars": "20" } }) });
    const a = await owner("chatapp");
    expect((await make(a.token, { mode: "teams", team: "t", channel: "c" })).status).toBe(400);
    expect((await make(a.token, { mode: "google_chat_app", space: "bad space" })).status).toBe(400);
    const started = await make(a.token, { mode: "google_chat_app", space: "spaces/AAAA1234", name: "ops", budget_usd_per_month: 0.5 });
    expect(started.status).toBe(202);
    const view = (await started.json()) as Record<string, unknown>;
    expect(view).toMatchObject({ kind: "webhook", format: "app", mode: "google_chat_app", target: { space: "AAAA1234" }, state: "pending" });
    expect(broker.enrollments[0]!.payload).toMatchObject({ aud: ["devicebasedauth.org"], grants: [{ actions: ["dba:chat:send"], resources: ["AAAA1234"], limits: { spend_usd_per_month: 0.5 } }] });
    // The as_me route does not make app endpoints.
    expect((await SELF.fetch(`${BASE}/v1/endpoints/as-me`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ mode: "google_chat_app", space: "AAAA1234" }) })).status).toBe(400);

    const id = String(view.id);
    const done = (await (await SELF.fetch(`${BASE}/v1/endpoints/${id}/as-me/finish`, { method: "POST", headers: auth(a.token) })).json()) as Record<string, unknown>;
    expect(done).toMatchObject({ state: "active", verified: true });
    const listed = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) })).json()) as { endpoints: Array<Record<string, unknown>> };
    expect(listed.endpoints.find((e) => e.id === id)).toMatchObject({ format: "app", mode: "google_chat_app", target: { space: "AAAA1234" } });

    expect(await processJob(job(a.topic, a.account_id, id, { title: "Deploy", message: "done <users/all>" }), E)).toBe("delivered");
    const call = broker.calls.at(-1)!;
    expect(call.path).toBe("/api/v1/google/chat-app/spaces/AAAA1234/messages");
    expect(call.proof).toMatchObject({ htm: "POST", htu: `${DBA_ISSUER}/api/v1/google/chat-app/spaces/AAAA1234/messages` });
    expect(Object.keys(call.body as object)).toEqual(["text"]);
    expect((call.body as { text: string }).text).toContain("Deploy");
    expect((call.body as { text: string }).text).not.toContain("<users/all>");
  });

  it("fails the message when DBA says the space is not bound", async () => {
    fakeDba({ answer: () => Response.json({ error: "not bound", code: "chat_space_not_bound" }, { status: 404 }) });
    const a = await owner("chatapp2");
    const id = String(((await (await make(a.token, { mode: "google_chat_app", space: "BBBB1234" })).json()) as Record<string, unknown>).id);
    await SELF.fetch(`${BASE}/v1/endpoints/${id}/as-me/finish`, { method: "POST", headers: auth(a.token) });
    expect(await processJob(job(a.topic, a.account_id, id, { message: "hi" }), E)).toBe("failed");
  });
});
