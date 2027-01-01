// Site-event producers (device-based-auth B11 J7, its spec/site-events.md): consent by signed DBA
// webhook, prepaid staging on the delivery queue, and delivery through a DBA publish token.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifySiteEvent } from "../src/vendor/devicebasedauth/site-events.js";
import { siteEventJwks } from "../src/site-events.ts";
import { consentedTypes, deliverSiteEvent, recordConsent, siteEventPrice, stageSiteEvent, type SiteEventJob } from "../src/site-event-producer.ts";
import { accountStub } from "../src/durable/account.ts";
import { DBA_ISSUER, dbaDevice, linkDba, sendDbaEvent } from "./dba.ts";
import { bootstrap, BASE } from "./helpers.ts";
import type { Env } from "../src/types.ts";

const e = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());


async function producerEnv() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const sent: SiteEventJob[] = [];
  const keys = JSON.stringify([{ kid: "subetha-events-test", jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) }]);
  return { sent, env: { ...e, SITE_EVENT_KEYS: keys, DBA_EVENTS_KEY: "dbak_events", BASE_URL: "https://subetha.us", DELIVERY: { send: async (job: SiteEventJob) => { sent.push(job); } } } as unknown as Env };
}

describe("devicebasedauth.org webhooks (B11 J7)", () => {
  it("stores the newest consent for the linked account only, keeping subetha's own types", async () => {
    const a = await bootstrap("evconsent", 1); const acct = await linkDba(a.account_id);
    expect((await sendDbaEvent("events.consent", { account: acct, types: ["balance.low", "endpoint.failed", "run.failed"], version: 5 })).status).toBe(204);
    expect(await consentedTypes(e, a.account_id)).toEqual(["balance.low", "endpoint.failed"]);
    expect((await sendDbaEvent("events.consent", { account: acct, types: [], version: 4 })).status).toBe(204);
    expect(await consentedTypes(e, a.account_id)).toEqual(["balance.low", "endpoint.failed"]);
    expect((await sendDbaEvent("events.consent", { account: "acct_nobody", types: ["balance.low"], version: 9 })).status).toBe(204);
    // Forged, misaddressed or malformed events are refused.
    expect((await sendDbaEvent("events.consent", { account: acct, types: [], version: 10 }, "cronly.org")).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/v1/dba/events`, { method: "POST", body: "eyJhbGciOiJub25lIn0.e30." })).status).toBe(400);
    expect(await consentedTypes(e, a.account_id)).toEqual(["balance.low", "endpoint.failed"]);
  });
});

describe("a full batch of revocations", () => {
  it("is taken whole: 100 credentials, the most DBA sends at once", async () => {
    const credentials = Array.from({ length: 100 }, (_, i) => ({
      cid: `crd_7Q2M9X4K1BZ0R${1000 + i}`, jti: `crd_7Q2M9X4K1BZ0R${1000 + i}.3`, exp: 1795600000, revoked_at: 1794999990,
      status: { idx: 4211 + i, uri: "https://status.devicebasedauth.org/v1/lists/0" },
    }));
    expect((await sendDbaEvent("credentials.revoked", { credentials })).status).toBe(204);
  });
});

describe("site event staging and delivery (B11 J7)", () => {
  it("charges site_event once per event id and stages only consented types", async () => {
    const { env: p, sent } = await producerEnv();
    const a = await bootstrap("evstage", 1); const acct = await linkDba(a.account_id);
    const before = (await accountStub(e, a.account_id).balance()).available;
    expect(await stageSiteEvent(p, a.account_id, { type: "balance.deposited", id: "cs_1", data: {} })).toBeNull();
    await recordConsent(e, { account: acct, types: ["balance.deposited", "account.frozen"], version: 1 });
    const job = await stageSiteEvent(p, a.account_id, { type: "balance.deposited", id: "cs_1", data: { amount_microdollars: 5 } });
    expect(job).toMatchObject({ kind: "site-event", dba_account: acct, type: "balance.deposited", jti: "balance_deposited_cs1", receipt: true, data: { charged_microdollars: siteEventPrice() } });
    expect(await stageSiteEvent(p, a.account_id, { type: "balance.deposited", id: "cs_1", data: {} })).toBeNull();
    expect(sent).toHaveLength(1);
    expect((await accountStub(e, a.account_id).balance()).available).toBe(before - siteEventPrice());
    // Unconfigured deployments stage nothing.
    expect(await stageSiteEvent({ ...p, DBA_EVENTS_KEY: undefined }, a.account_id, { type: "account.frozen", id: "f", data: {} })).toBeNull();
    expect(siteEventPrice()).toBe(61);
  });

  it("delivers to the token's topic, sends a receipt for account events, and withdraws on refusal", async () => {
    const { env: p } = await producerEnv();
    const a = await bootstrap("evdeliver", 1); const acct = await linkDba(a.account_id);
    await recordConsent(e, { account: acct, types: ["balance.low", "endpoint.failed"], version: 1 });
    const token = (await dbaDevice(acct, { service: "events", grants: [{ actions: ["subetha:publish"], resources: ["@me/events"] }] })).credential;
    const calls: { url: string; body: unknown }[] = [];
    let answer = () => Response.json({ token, topic: "@evdeliver/events", types: ["balance.low", "endpoint.failed"], expires_at: 1 });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return url.endsWith("/event-token") ? answer() : new Response(null, { status: 200 });
    });
    const published: Request[] = [];
    const publish = async (req: Request) => { published.push(req.clone()); return SELF.fetch(new Request(req.url.replace("https://subetha.us", BASE), req)); };
    const job: SiteEventJob = { kind: "site-event", account: a.account_id, dba_account: acct, type: "balance.low", jti: "balance_low_1", receipt: true, data: { balance_microdollars: 1 } };
    expect(await deliverSiteEvent(job, p, publish)).toBe("done");
    expect(calls.map((c) => c.url)).toEqual([`${DBA_ISSUER}/api/v1/joined/event-token`, `${DBA_ISSUER}/api/v1/joined/event-receipt`]);
    expect(calls[0]!.body).toEqual({ account: acct, source: "subetha.us" });
    expect(published[0]!.url).toBe("https://subetha.us/@evdeliver/events");
    const event = await published[0]!.text();
    expect(calls[1]!.body).toEqual({ event });
    const { payload } = await verifySiteEvent(event, { jwks: siteEventJwks(p), issuer: "https://subetha.us", account: acct });
    expect(payload).toMatchObject({ type: "balance.low", jti: "balance_low_1" });
    // endpoint.failed is not an account event: no receipt.
    calls.length = 0;
    expect(await deliverSiteEvent({ ...job, type: "endpoint.failed", jti: "endpoint_failed_1", receipt: false }, p, publish)).toBe("done");
    expect(calls).toHaveLength(1);
    // DBA unavailable: retry. DBA refusal: consent withdrawn.
    answer = () => new Response("down", { status: 503 });
    expect(await deliverSiteEvent(job, p, publish)).toBe("retry");
    answer = () => Response.json({ code: "events_paused" }, { status: 409 });
    expect(await deliverSiteEvent(job, p, publish)).toBe("done");
    expect(await consentedTypes(e, a.account_id)).toEqual([]);
  });
});
