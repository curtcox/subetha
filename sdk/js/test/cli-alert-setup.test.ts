// CLI alert-setup commands and SDK sealing helpers (^cli-alert-setup):
// - topics set/get/list, endpoints add/verify/update/delete, subscriptions add/update/delete
// - --dba / --dba-profile sends DBA headers (dba headers) instead of a signed device key
// - `subetha token create --sealed` generates a P-256 key, sends seal_to, waits through
//   gate_pending with fresh DBA headers, unseals, and writes ONLY the secret to stdout
import { describe, expect, it, vi } from "vitest";
import { main, type Config } from "../src/cli.ts";
import { SubEtha } from "../src/client.ts";
import { checkSealingKey, generateSealingKey, openSealed, sealTo, type SealingPublicJwk } from "../src/protocol/index.ts";

function makeIo(env: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [];
  const dbaCalls: { method: string; url: string; profile?: string }[] = [];
  let cfg: Config = {};
  let proofN = 0;
  return {
    out,
    err,
    dbaCalls,
    get cfg() { return cfg; },
    io: {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      env,
      readConfig: async () => cfg,
      writeConfig: async (c: Config) => { cfg = c; },
      sleep: async () => {},
      gatePollMs: 1,
      dbaHeaders: async (method: string, url: string, profile?: string) => {
        dbaCalls.push({ method, url, profile });
        return { Authorization: "DBA cred_test", DPoP: `proof_${++proofN}` };
      },
    },
  };
}

describe("SDK sealing and CLI alert setup (^cli-alert-setup)", () => {
  it("seals and unseals a token secret via SDK createToken({ seal_to }) + openSealed", async () => {
    const pair = await generateSealingKey();
    const expectedSecret = "se_abcdefghijklmnop_12345678901234567890123456789012";
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { seal_to?: unknown; scopes: string[] };
      const pub = await checkSealingKey(body.seal_to);
      const sealed_token = await sealTo(pub, expectedSecret);
      return new Response(JSON.stringify({ id: "tok_1", sealed_token, scopes: body.scopes }), { status: 201 });
    });
    const client = new SubEtha({ baseUrl: "https://x.test", token: "se_admin", fetch: fetchMock as unknown as typeof fetch });
    const res = await client.createToken({ scopes: ["publish:@me/ops"], daily_cap_usd: 0.5, expires_in_s: 3600, seal_to: pair.publicJwk });
    expect(res.token).toBeUndefined();
    expect(res.sealed_token).toBeTruthy();
    expect(await openSealed(pair.privateJwk, res.sealed_token!)).toBe(expectedSecret);
  });

  it("runs topics, endpoints, subscriptions, and whoami as an enrolled DBA device with --dba-profile", async () => {
    const requests: { method: string; url: string; auth: string | null; dpop: string | null; body?: unknown }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      const h = new Headers(init.headers);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init.method ?? "GET", url, auth: h.get("authorization"), dpop: h.get("dpop"), body });
      if (url.endsWith("/v1/whoami")) return new Response(JSON.stringify({ handle: "alice" }));
      if (url.includes("/v1/topics/@alice/ops")) return new Response(JSON.stringify({ name: "@alice/ops", policy: body?.policy ?? {} }));
      if (url.endsWith("/v1/endpoints") && init.method === "POST") return new Response(JSON.stringify({ id: "ep_1", kind: "email", verified: false }), { status: 201 });
      if (url.endsWith("/v1/endpoints/ep_1/verify")) return new Response(JSON.stringify({ id: "ep_1", verified: true }));
      if (url.endsWith("/v1/endpoints/ep_1") && init.method === "PATCH") return new Response(JSON.stringify({ id: "ep_1", name: "On-call" }));
      if (url.endsWith("/v1/subscriptions") && init.method === "POST") return new Response(JSON.stringify({ id: "sub_1", topic: "@alice/ops", endpoint_id: "ep_1", after_s: 60 }), { status: 201 });
      if (url.endsWith("/v1/subscriptions/sub_1") && init.method === "PATCH") return new Response(JSON.stringify({ id: "sub_1", paused: true }));
      if (url.endsWith("/v1/subscriptions/sub_1") && init.method === "DELETE") return new Response(JSON.stringify({ deleted: true }));
      return new Response(JSON.stringify({ ok: true }));
    });
    const t = makeIo({ SUBETHA_URL: "https://x.test" });
    const io = { ...t.io, fetch: fetchMock as unknown as typeof fetch };

    // whoami via --dba-profile
    expect(await main(["whoami", "--dba-profile", "ops"], io, async () => "")).toBe(0);
    expect(t.out[0]).toContain("@alice");
    expect(t.dbaCalls[0]).toEqual({ method: "GET", url: "https://x.test/v1/whoami", profile: "ops" });

    // topics set with alert policy flags
    expect(await main([
      "topics", "set", "@alice/ops", "--dba-profile", "ops",
      "--retention-s", "86400", "--daily-cap", "1.5",
      "--min-priority", '{"sms":4,"voice":5}',
      "--dead-letter", "@alice/ops_dlq", "--dead-letter-on", "failed,unacknowledged",
      "--quiet-hours", '{"start":"22:00","end":"07:00","tz":"UTC"}',
    ], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({
      policy: {
        retention_s: 86400,
        daily_cap_micros: 1_500_000,
        min_priority: { sms: 4, voice: 5 },
        dead_letter: "@alice/ops_dlq",
        dead_letter_on: ["failed", "unacknowledged"],
        quiet_hours: { start: "22:00", end: "07:00", tz: "UTC" },
      },
    });

    // endpoints add, verify, update
    expect(await main(["--dba", "endpoints", "add", "email", "ops@example.com", "--topics", "@alice/ops", "--name", "Primary"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ kind: "email", address: "ops@example.com", topics: ["@alice/ops"], name: "Primary" });
    expect(requests.at(-1)!.auth).toBe("DBA cred_test");

    expect(await main(["endpoints", "verify", "ep_1", "123456"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ code: "123456" });

    expect(await main(["endpoints", "update", "ep_1", "--name", "On-call", "--inbound-topic", "none"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ name: "On-call", inbound_topic: null });

    // subscriptions add, update, delete
    expect(await main(["subscriptions", "add", "@alice/ops", "ep_1", "--after-s", "60", "--min-priority", "4", "--tags", "pager"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ topic: "@alice/ops", endpoint_id: "ep_1", after_s: 60, min_priority: 4, filter: { tags: ["pager"] } });

    expect(await main(["subscriptions", "update", "sub_1", "--paused", "true", "--min-priority", "none"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.body).toEqual({ paused: true, min_priority: null });

    expect(await main(["subscriptions", "delete", "sub_1"], io, async () => "")).toBe(0);
    expect(requests.at(-1)!.method).toBe("DELETE");
  });

  it("token create --sealed waits through gate_pending with fresh DBA proofs, unseals, and writes ONLY the secret to stdout", async () => {
    const secret = "se_sealedtokenid123_secretvalue0123456789012345678901";
    const dpopSeen: string[] = [];
    let attempt = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit = {}) => {
      attempt++;
      const h = new Headers(init.headers);
      dpopSeen.push(h.get("dpop") ?? "");
      const body = JSON.parse(String(init.body)) as { seal_to?: SealingPublicJwk; scopes: string[]; daily_cap_usd: number; expires_in_s: number };
      expect(body.seal_to).toMatchObject({ kty: "EC", crv: "P-256" });
      expect((body.seal_to as unknown as Record<string, unknown>).d).toBeUndefined();
      if (attempt < 3) {
        return new Response(JSON.stringify({ error: "forbidden", code: "gate_pending", message: "waiting", gate_request: { id: "gr_99", number: "42" } }), { status: 403 });
      }
      const sealed_token = await sealTo(await checkSealingKey(body.seal_to), secret);
      return new Response(JSON.stringify({ id: "tok_99", sealed_token, scopes: body.scopes }), { status: 201 });
    });
    const t = makeIo({ SUBETHA_URL: "https://x.test" });
    const io = { ...t.io, fetch: fetchMock as unknown as typeof fetch };

    const code = await main([
      "token", "create", "--dba", "--sealed",
      "--scopes", "publish:@alice/ops",
      "--daily-cap", "0.5",
      "--expires-s", "1800",
      "--wait", "30",
    ], io, async () => "");

    expect(code).toBe(0);
    // Stdout holds ONLY the unsealed secret (safe for piping into a secret store).
    expect(t.out).toEqual([secret]);
    // Progress notice went to stderr only, once.
    expect(t.err).toHaveLength(1);
    expect(t.err[0]).toContain("gr_99");
    expect(t.err[0]).not.toContain(secret);
    // Each retry obtained a fresh DPoP proof from dba headers.
    expect(dpopSeen).toEqual(["proof_1", "proof_2", "proof_3"]);
  });
});
