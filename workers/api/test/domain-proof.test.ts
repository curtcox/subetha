import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/types.ts";

const origin = "http://localhost:8787";
const manage = "/v1/dba/domain-proof";
const wellKnown = "/.well-known/devicebasedauth.json";
const key = "test_domain_proof_secret_only_for_unit_tests";

it("publishes on the configured origin and cleans up only the matching proof", async () => {
  const bindings = { ...env, BASE_URL: origin, DBA_DOMAIN_PROOF_KEY: key } as Env;
  const initial = {
    format: "dba-domain-proof/1", account: "acct_test", hostname: "localhost:8787",
    challenge: `dbadp_payload.${"a".repeat(43)}`, expires_at: Math.floor(Date.now() / 1000) + 60
  };
  const publish = (body: object, options: { host?: string; token?: string } = {}) =>
    app.request((options.host ?? origin) + manage, {
      method: "PUT", headers: { "X-DBA-Domain-Proof-Key": options.token ?? key }, body: JSON.stringify(body)
    }, bindings);
  const cleanup = (tag: string) => app.request(origin + manage, {
    method: "DELETE", headers: { "X-DBA-Domain-Proof-Key": key, "If-Match": tag }
  }, bindings);

  expect((await publish(initial, { token: "wrong" })).status).toBe(401);
  const otherEnvironment = { ...bindings, DBA_DOMAIN_PROOF_KEY: "another_environment_proof_publishing_key" };
  expect((await app.request(origin + manage, {
    method: "PUT", headers: { "X-DBA-Domain-Proof-Key": key }, body: JSON.stringify(initial)
  }, otherEnvironment)).status).toBe(401);
  expect((await app.request(origin + manage, {}, { ...bindings, DBA_DOMAIN_PROOF_KEY: undefined })).status).toBe(404);
  expect((await publish(initial, { host: "https://subetha.us" })).status).toBe(404);
  expect((await publish({ ...initial, hostname: "subetha.us" })).status).toBe(400);
  expect((await app.request(origin + manage, {}, bindings)).status).toBe(401);

  const first = await publish(initial);
  expect(first.status).toBe(200);
  const firstTag = first.headers.get("ETag")!;
  expect((await publish(initial)).headers.get("ETag")).toBe(firstTag);
  const publicRead = await app.request(origin + wellKnown, {}, bindings);
  expect(publicRead.headers.get("Cache-Control")).toBe("no-store");
  expect(await publicRead.json()).toEqual(initial);
  expect((await app.request("https://subetha.us" + wellKnown, {}, bindings)).status).toBe(404);
  const inspected = await app.request(origin + manage, { headers: { "X-DBA-Domain-Proof-Key": key } }, bindings);
  expect(inspected.headers.get("ETag")).toBe(firstTag);
  const unconditional = await app.request(origin + manage, { method: "DELETE", headers: { "X-DBA-Domain-Proof-Key": key } }, bindings);
  expect(unconditional.status).toBe(428);
  expect(await unconditional.json()).toMatchObject({ error: "proof_precondition_required" });

  const next = await publish({ ...initial, challenge: `dbadp_payload.${"b".repeat(43)}` });
  expect(next.status).toBe(200);
  expect((await cleanup(firstTag)).status).toBe(412);
  expect((await cleanup(next.headers.get("ETag")!)).status).toBe(204);
  expect((await cleanup(next.headers.get("ETag")!)).status).toBe(204);
  expect((await app.request(origin + wellKnown, {}, bindings)).status).toBe(404);
  expect((await publish({ ...initial, expires_at: 1 })).status).toBe(400);
});
