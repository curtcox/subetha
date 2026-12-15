// devicebasedauth.org B16 GO11 (its google_integration §15.4): keyless FCM. A push credential
// names the owner's DBA `fcm` link; subetha holds a DBA credential for dba:links:token on that one
// link and asks DBA for a short-lived FCM token per batch. No service-account key is stored.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import { clearFcmTokenCache } from "../src/delivery/fcm.ts";
import { renewEndpointCredentials } from "../src/as-me.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { DBA_ISSUER } from "./dba.ts";
import { fakeDba, owner } from "./fake-broker.ts";
import { auth, BASE } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());
const LINK = "lnk_0123456789ABCDEF";

function stubFcm(answer: () => Response = () => Response.json({ name: "projects/acme-app/messages/1" })) {
  const sends: { url: string; authorization: string | null }[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://fcm.googleapis.com/")) return real(input, init);
    sends.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    return answer();
  });
  return sends;
}

const create = (token: string, body: unknown) => SELF.fetch(`${BASE}/v1/push/credentials`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });

describe("keyless FCM through a devicebasedauth.org link", () => {
  it("enrolls one link's tokens, sends with a DBA-issued token cached per batch, and revokes on delete", async () => {
    clearFcmTokenCache();
    const sends = stubFcm();
    let dbaTokens = 0;
    const broker = fakeDba({ answer: () => { dbaTokens++; return Response.json({ access_token: "ya29.link", token_type: "Bearer", expires_in: 3500, provider: "google", operation: "fcm", link: LINK, cost_microdollars: 50 }); } });
    const a = await owner("fcmlink");
    expect((await create(a.token, { kind: "fcm", dba_link: "nope", project_id: "acme-app" })).status).toBe(400);
    expect((await create(a.token, { kind: "fcm", dba_link: LINK, project_id: "acme-app", private_key: "x" })).status).toBe(400);
    const started = await create(a.token, { kind: "fcm", name: "Acme", dba_link: LINK, project_id: "acme-app", budget_usd_per_month: 0.25 });
    expect(started.status).toBe(202);
    const view = (await started.json()) as Record<string, unknown>;
    expect(view).toMatchObject({ kind: "fcm", source: "dba_link", dba_link: LINK, project_id: "acme-app", is_default: true, dba: { state: "pending", approval_url: `${DBA_ISSUER}/approve.html#enr_ticket` } });
    expect(JSON.stringify(view)).not.toContain("secret-poll");
    expect(broker.enrollments[0]!.payload).toMatchObject({ aud: ["devicebasedauth.org"], requested_by: "https://subetha.us", requested_account: a.dbaAccount,
      grants: [{ actions: ["dba:links:token"], resources: [LINK], limits: { spend_usd_per_month: 0.25 } }] });

    const ep = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "fcm", address: "keyless-fcm-token-" + "z".repeat(40) }) })).json()) as { id: string };
    const job = async (): Promise<DeliveryJob> => ({
      topic: a.topic, owner: a.account_id, message: { topic: a.topic, id: `01JD${crypto.randomUUID().replace(/-/g, "").slice(0, 22).toUpperCase()}`, title: "Ping", message: "hello", priority: 4 },
      sub: { id: "s_keyless", transport: "fcm", endpoint: ep.id }, reservation: { ref: await reserve(E, a.account_id, 1000), micros: 1000 }, attempt: 0,
    });
    // Not approved yet: the message fails rather than falling back to the operator's key.
    expect(await processJob(await job(), E)).toBe("failed");
    expect(sends).toHaveLength(0);

    const id = String(view.id);
    const done = (await (await SELF.fetch(`${BASE}/v1/push/credentials/${id}/finish`, { method: "POST", headers: auth(a.token) })).json()) as Record<string, unknown>;
    expect(done).toMatchObject({ dba: { state: "active", credential: { id: expect.stringMatching(/^crd_xf/) } } });

    expect(await processJob(await job(), E)).toBe("delivered");
    expect(await processJob(await job(), E)).toBe("delivered");
    expect(dbaTokens).toBe(1);
    const call = broker.calls.find((c) => c.path === `/api/v1/links/${LINK}/token`)!;
    expect(call.body).toEqual({ operation: "fcm" });
    expect(call.authorization).toMatch(/^DBA ey/);
    expect(call.proof).toMatchObject({ htm: "POST", htu: `${DBA_ISSUER}/api/v1/links/${LINK}/token` });
    expect(sends.map((s) => s.url)).toEqual(Array(2).fill("https://fcm.googleapis.com/v1/projects/acme-app/messages:send"));
    expect(sends[0]!.authorization).toBe("Bearer ya29.link");

    // The DBA credential renews with the as_me ones.
    const row = await E.DB.prepare("SELECT exp FROM endpoint_credentials WHERE endpoint_id = ?").bind(id).first<{ exp: number }>();
    expect((await renewEndpointCredentials(E, (row!.exp - 86400) * 1000)).renewed).toBeGreaterThanOrEqual(1);

    expect((await SELF.fetch(`${BASE}/v1/push/credentials/${id}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(broker.revoked).toHaveLength(1);
    expect(await E.DB.prepare("SELECT 1 FROM endpoint_credentials WHERE endpoint_id = ?").bind(id).first()).toBeNull();
  });

  it("treats a DBA refusal (monthly limit reached) as permanent for the message", async () => {
    clearFcmTokenCache();
    const sends = stubFcm();
    fakeDba({ answer: () => Response.json({ error: "limit", code: "credential_budget_reached" }, { status: 402 }) });
    const a = await owner("fcmlink2");
    const id = String(((await (await create(a.token, { kind: "fcm", dba_link: LINK, project_id: "acme-app" })).json()) as Record<string, unknown>).id);
    await SELF.fetch(`${BASE}/v1/push/credentials/${id}/finish`, { method: "POST", headers: auth(a.token) });
    const ep = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "fcm", address: "keyless-fcm-token-" + "y".repeat(40) }) })).json()) as { id: string };
    const job: DeliveryJob = { topic: a.topic, owner: a.account_id, message: { topic: a.topic, id: "01JD00000000000000000000K2", message: "hi" },
      sub: { id: "s_keyless2", transport: "fcm", endpoint: ep.id }, reservation: { ref: await reserve(E, a.account_id, 1000), micros: 1000 }, attempt: 0 };
    expect(await processJob(job, E)).toBe("failed");
    expect(sends).toHaveLength(0);
  });
});
