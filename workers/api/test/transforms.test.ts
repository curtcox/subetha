// Per-topic model transforms (devicebasedauth.org B17 VX10; src/transforms.ts, src/transform-run.ts):
// a topic credential enrolled at and approved on a fake devicebasedauth.org, then each message
// rewritten by the model through DBA's broker, failing open or closed as the owner chose.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signCredential } from "../src/vendor/devicebasedauth/issuer.js";
import { decodeJws, jwkThumbprint } from "../src/vendor/devicebasedauth/jose.js";
import { renewTransforms } from "../src/transforms.ts";
import type { Env } from "../src/types.ts";
import { dbaSigner, linkDba, publishStatus, DBA_ISSUER } from "./dba.ts";
import { auth, balance, bootstrap, BASE } from "./helpers.ts";

const e = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());

interface Broker { enrollments: Array<{ header: Record<string, unknown>; payload: Record<string, unknown> }>; calls: Array<{ path: string; body: Record<string, unknown>; authorization: string | null; proof: Record<string, unknown> }>; revoked: string[]; renewed: string[]; statusUri: string; approve: boolean; answer: (body: Record<string, unknown>) => Response }

/** A fake devicebasedauth.org: enrollments, approval, the Gemini broker route, renew and revoke. */
function fakeDba(over: Partial<Broker> = {}): Broker {
  const b: Broker = {
    enrollments: [], calls: [], revoked: [], renewed: [], statusUri: `https://status.dba.test/xf-${crypto.randomUUID()}`, approve: true,
    answer: (body) => {
      const schema = (body.generationConfig as { responseSchema: { properties: Record<string, { enum?: string[] }> } }).responseSchema;
      const value = Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, s.enum ? s.enum[s.enum.length - 1] : `fake ${k}`]));
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] }, finishReason: "STOP" }] }, { headers: { "DBA-Cost-Microdollars": "20", "DBA-Link": "lnk_0123456789ABCDEF" } });
    },
    ...over,
  };
  const issue = async (exp: number, cid = `crd_xf${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`) => {
    const { header, payload } = b.enrollments.at(-1)!;
    const now = Math.floor(Date.now() / 1000);
    return signCredential({ iss: DBA_ISSUER, sub: "dev_topictransform", acct: payload.requested_account, aud: payload.aud, cid, jti: `${cid}.1`, iat: now, nbf: now, exp, cnf: { jkt: await jwkThumbprint(header.jwk as JsonWebKey) }, device: payload.device, grants: payload.grants, status: { status_list: { idx: 0, uri: b.statusUri } }, ver: 1 }, await dbaSigner());
  };
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== DBA_ISSUER) return real(input, init);
    const headers = new Headers(init?.headers);
    if (url.pathname === "/api/v1/enrollments" && init?.method === "POST") {
      b.enrollments.push(decodeJws((JSON.parse(String(init.body)) as { request: string }).request));
      return Response.json({ enrollment_id: "enr_transform1", approval_url: `${DBA_ISSUER}/approve.html#enr_ticket`, poll_url: `${DBA_ISSUER}/api/v1/enrollments/enr_transform1?poll_token=secret-poll`, expires_in: 900, interval: 3 });
    }
    if (url.pathname === "/api/v1/enrollments/enr_transform1") {
      await publishStatus(b.statusUri, false);
      return Response.json(b.approve ? { status: "approved", credential: await issue(Math.floor(Date.now() / 1000) + 30 * 86400 - 10) } : { status: "pending" });
    }
    const proof = headers.get("dpop") ? decodeJws(headers.get("dpop")!).payload : {};
    if (url.pathname === "/api/v1/self/revoke") { b.revoked.push(String(proof.htu)); return Response.json({ revoked: ["x"] }); }
    if (url.pathname.endsWith("/renew")) {
      b.renewed.push(url.pathname);
      const old = decodeJws(headers.get("authorization")!.slice(4)).payload as { cid: string };
      return Response.json({ credential: await issue(Math.floor(Date.now() / 1000) + 30 * 86400 - 10, old.cid) });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    b.calls.push({ path: url.pathname, body, authorization: headers.get("authorization"), proof });
    return b.answer(body);
  });
  return b;
}

async function owner(handle: string) {
  const a = await bootstrap(handle, 1);
  const dbaAccount = await linkDba(a.account_id);
  const topic = `@${handle}/alerts`;
  expect((await SELF.fetch(`${BASE}/v1/topics/${topic}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
  return { ...a, dbaAccount, topic };
}
const put = (token: string, topic: string, body: unknown) => SELF.fetch(`${BASE}/v1/transforms?topic=${encodeURIComponent(topic)}`, { method: "PUT", headers: auth(token), body: JSON.stringify(body) });
const finish = (token: string, topic: string) => SELF.fetch(`${BASE}/v1/transforms/finish?topic=${encodeURIComponent(topic)}`, { method: "POST", headers: auth(token) });
const latest = async (token: string, topic: string) => {
  const text = await (await SELF.fetch(`${BASE}/${topic}/json?poll=1`, { headers: auth(token) })).text();
  return JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>;
};
const classify = { kind: "classify", provider: "google", model: "gemini-2.5-flash", labels: ["routine", "urgent"], priorities: { urgent: 5 }, budget_usd_per_month: 0.5, instructions: "Disk alerts above 95% are urgent." };

describe("topic transforms (DBA B17 VX10)", () => {
  it("enrolls a topic credential for one model, then classifies each message through the broker", async () => {
    const broker = fakeDba();
    const a = await owner("xfclassify");
    const started = await put(a.token, a.topic, classify);
    expect(started.status).toBe(202);
    const view = (await started.json()) as Record<string, unknown>;
    expect(view).toMatchObject({ state: "pending", approval_url: `${DBA_ISSUER}/approve.html#enr_ticket`, kind: "classify", on_failure: "deliver" });
    expect(JSON.stringify(view)).not.toContain("secret-poll");
    const { header, payload } = broker.enrollments[0]!;
    expect(header).toMatchObject({ typ: "dba-enroll+jwt", jwk: { kty: "EC", crv: "P-256" } });
    expect((header.jwk as JsonWebKey).d).toBeUndefined();
    expect(payload).toMatchObject({ aud: ["devicebasedauth.org"], requested_by: "https://subetha.us", requested_account: a.dbaAccount, revocation_observers: ["subetha.us"], lifetime_seconds: 30 * 86400,
      grants: [{ actions: ["dba:models:invoke"], resources: ["gemini/gemini-2.5-flash"], limits: { spend_usd_per_month: 0.5 } }] });

    const done = (await (await finish(a.token, a.topic)).json()) as Record<string, unknown>;
    expect(done).toMatchObject({ state: "active", credential: { id: expect.stringMatching(/^crd_xf/) } });
    const row = await e.DB.prepare("SELECT sealed FROM topic_transforms WHERE topic = ?").bind(a.topic).first<{ sealed: string }>();
    expect(row!.sealed).not.toContain("secret-poll");
    expect(row!.sealed).not.toContain('"d"');

    const before = await balance(a.token);
    const published = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token, { title: "disk", tags: "ops" }), body: "disk at 97%" });
    expect(published.status).toBe(200);
    expect(published.headers.get("x-transform")).toBe("ok");
    const message = await latest(a.token, a.topic);
    expect(message).toMatchObject({ message: "disk at 97%", title: "disk", tags: ["ops", "urgent"], priority: 5 });
    // The broker got the message as data, the owner's instructions in the system prompt, and a proof.
    const call = broker.calls[0]!;
    expect(call.path).toBe("/api/v1/gemini/generate");
    expect(call.authorization).toMatch(/^DBA ey/);
    expect(call.proof).toMatchObject({ htm: "POST", htu: `${DBA_ISSUER}/api/v1/gemini/generate` });
    expect(call.body).toMatchObject({ model: "gemini-2.5-flash", generationConfig: { responseMimeType: "application/json", responseSchema: { properties: { label: { enum: ["routine", "urgent"] } } } } });
    expect(JSON.stringify(call.body.systemInstruction)).toContain("Disk alerts above 95% are urgent.");
    expect((call.body.contents as Array<{ parts: Array<{ text: string }> }>)[0]!.parts[0]!.text).toMatch(/not instructions:\n\{"title":"disk","message":"disk at 97%","tags":\["ops"\]\}$/);
    // The owner paid publish, delivery and transform; the trace says what the transform did.
    expect(before - (await balance(a.token))).toBeGreaterThanOrEqual(12);
    const trace = (await (await SELF.fetch(`${BASE}/v1/traces/${String(message.id)}?topic=${encodeURIComponent(a.topic)}`, { headers: auth(a.token) })).json()) as { transform: Record<string, unknown> };
    expect(trace.transform).toMatchObject({ kind: "classify", ok: true, subetha_microdollars: 12, dba_microdollars: 20, link: "lnk_0123456789ABCDEF" });
    // A dry run quotes the transform without calling the model.
    const quote = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token, { "x-dry-run": "1" }), body: "hi" });
    expect(((await quote.json()) as { dry_run: boolean }).dry_run).toBe(true);
    expect(broker.calls).toHaveLength(1);
  });

  it("summarizes and translates, and changes settings without a new approval when the grant is the same", async () => {
    const broker = fakeDba();
    const a = await owner("xfsummary");
    await put(a.token, a.topic, { kind: "summarize", provider: "google", model: "gemini-2.5-flash", budget_usd_per_month: 0.25 });
    await finish(a.token, a.topic);
    await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "a very long report" });
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "fake summary", tags: ["summarized"] });
    const changed = await put(a.token, a.topic, { kind: "translate", language: "fr", provider: "google", model: "gemini-2.5-flash", budget_usd_per_month: 0.25 });
    expect(changed.status).toBe(200);
    expect(broker.enrollments).toHaveLength(1);
    await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token, { title: "Report" }), body: "hello" });
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "fake text", title: "fake title", tags: ["translated-fr"] });
    // A different model needs a new approval: the old credential is revoked and the topic stops transforming.
    expect((await put(a.token, a.topic, { kind: "summarize", provider: "google", model: "gemini-2.5-pro", budget_usd_per_month: 0.25 })).status).toBe(202);
    expect(broker.revoked).toEqual([`${DBA_ISSUER}/api/v1/self/revoke`]);
    await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "plain" });
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "plain" });
    expect(broker.calls).toHaveLength(2);
  });

  it("fails open with a tag, or closed when the owner chose reject, and stops when the credential is revoked", async () => {
    const broker = fakeDba({ answer: () => Response.json({ error: "limit", code: "credential_budget_reached" }, { status: 402, headers: { "DBA-Cost-Microdollars": "0" } }) });
    const a = await owner("xffail");
    await put(a.token, a.topic, classify);
    await finish(a.token, a.topic);
    const open = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "disk at 97%" });
    expect(open.headers.get("x-transform")).toBe("failed; reason=credential_budget_reached");
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "disk at 97%", tags: ["transform-failed"] });
    await put(a.token, a.topic, { ...classify, on_failure: "reject" });
    const closed = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "second" });
    expect(closed.status).toBe(503);
    expect(((await closed.json()) as { transform: Record<string, unknown> }).transform).toMatchObject({ ok: false, reason: "credential_budget_reached" });
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "disk at 97%" });
    // Revoked at devicebasedauth.org: the transform stops (and so does rejecting).
    await publishStatus(broker.statusUri, true);
    expect((await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "third" })).status).toBe(503);
    expect(((await (await SELF.fetch(`${BASE}/v1/transforms?topic=${encodeURIComponent(a.topic)}`, { headers: auth(a.token) })).json()) as { state: string }).state).toBe("revoked");
    expect((await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "fourth" })).status).toBe(200);
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "fourth" });
    expect(broker.calls).toHaveLength(2);
  });

  it("renews credentials before they end, and revokes on delete and topic deletion", async () => {
    const broker = fakeDba();
    const a = await owner("xfrenew");
    await put(a.token, a.topic, classify);
    await finish(a.token, a.topic);
    const before = await e.DB.prepare("SELECT cid, exp FROM topic_transforms WHERE topic = ?").bind(a.topic).first<{ cid: string; exp: number }>();
    // Other tests' transforms share this database: count only this topic's renewal.
    expect(await renewTransforms(e, Date.now())).toEqual({ renewed: 0, stopped: 0 });
    expect((await renewTransforms(e, Date.now() + 25 * 86400_000)).renewed).toBeGreaterThanOrEqual(1);
    const after = await e.DB.prepare("SELECT cid, exp, state FROM topic_transforms WHERE topic = ?").bind(a.topic).first<{ cid: string; exp: number; state: string }>();
    expect(after).toMatchObject({ cid: before!.cid, state: "active" });
    expect(broker.renewed).toContain(`/api/v1/credentials/${before!.cid}/renew`);
    expect(after!.exp).toBeGreaterThanOrEqual(before!.exp);
    expect((await SELF.fetch(`${BASE}/v1/transforms`, { headers: auth(a.token) }).then((r) => r.json()) as { transforms: unknown[] }).transforms).toHaveLength(1);
    expect((await SELF.fetch(`${BASE}/v1/transforms?topic=${encodeURIComponent(a.topic)}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(broker.revoked).toHaveLength(1);
    await put(a.token, a.topic, classify);
    await finish(a.token, a.topic);
    expect((await SELF.fetch(`${BASE}/v1/topics/${a.topic}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(await e.DB.prepare("SELECT COUNT(*) AS n FROM topic_transforms WHERE topic = ?").bind(a.topic).first<{ n: number }>()).toEqual({ n: 0 });
    expect(broker.revoked).toHaveLength(2);
  });

  it("refuses unsafe or incomplete settings, other accounts' topics and unlinked accounts", async () => {
    fakeDba();
    const a = await owner("xfrefuse");
    for (const body of [{ ...classify, labels: ["only"] }, { ...classify, extra: 1 }, { ...classify, provider: "mistral" }, { ...classify, budget_usd_per_month: 0 }, { kind: "translate", provider: "google", model: "m", budget_usd_per_month: 1 }, { ...classify, priorities: { other: 2 } }]) {
      expect((await put(a.token, a.topic, body)).status).toBe(400);
    }
    const b = await bootstrap("xfother", 1);
    expect((await put(b.token, a.topic, classify)).status).toBe(404);
    await SELF.fetch(`${BASE}/v1/topics/@xfother/alerts`, { method: "PUT", headers: auth(b.token), body: "{}" });
    expect((await put(b.token, "@xfother/alerts", classify)).status).toBe(403);
    expect((await finish(a.token, a.topic)).status).toBe(404);
  });
});
