// A fake devicebasedauth.org for topic-credential tests (transforms.test.ts, topic-ask.test.ts):
// enrollments, approval, the Gemini broker route, renew and revoke.
import { SELF } from "cloudflare:test";
import { expect, vi } from "vitest";
import { signCredential } from "../src/vendor/devicebasedauth/issuer.js";
import { decodeJws, jwkThumbprint } from "../src/vendor/devicebasedauth/jose.js";
import { dbaSigner, linkDba, publishStatus, DBA_ISSUER } from "./dba.ts";
import { auth, bootstrap, BASE } from "./helpers.ts";

export interface Broker { enrollments: Array<{ header: Record<string, unknown>; payload: Record<string, unknown> }>; calls: Array<{ path: string; body: Record<string, unknown>; authorization: string | null; proof: Record<string, unknown> }>; revoked: string[]; renewed: string[]; statusUri: string; approve: boolean; answer: (body: Record<string, unknown>) => Response }

/** A fake devicebasedauth.org: enrollments, approval, the Gemini broker route, renew and revoke. */
export function fakeDba(over: Partial<Broker> = {}): Broker {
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

export async function owner(handle: string) {
  const a = await bootstrap(handle, 1);
  const dbaAccount = await linkDba(a.account_id);
  const topic = `@${handle}/alerts`;
  expect((await SELF.fetch(`${BASE}/v1/topics/${topic}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
  return { ...a, dbaAccount, topic };
}
export const put = (token: string, topic: string, body: unknown) => SELF.fetch(`${BASE}/v1/transforms?topic=${encodeURIComponent(topic)}`, { method: "PUT", headers: auth(token), body: JSON.stringify(body) });
export const finish = (token: string, topic: string) => SELF.fetch(`${BASE}/v1/transforms/finish?topic=${encodeURIComponent(topic)}`, { method: "POST", headers: auth(token) });
export const latest = async (token: string, topic: string) => {
  const text = await (await SELF.fetch(`${BASE}/${topic}/json?poll=1`, { headers: auth(token) })).text();
  return JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>;
};
