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

  it("asks for nothing that needs an online decision when the relay says it can't make one (^online-ready)", async () => {
    const asked: { url: string; headers: Headers }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      asked.push({ url, headers: new Headers(init.headers) });
      return Response.json({ devicebasedauth: { online_decisions: false } });
    });
    for (const command of [["token", "create", "--dba", "--sealed", "--scopes", "publish:@alice/ops"], ["dba", "link", "--dba"]]) {
      const t = makeIo({ SUBETHA_URL: "https://x.test" });
      expect(await main(command, { ...t.io, fetch: fetchMock as unknown as typeof fetch }, async () => "")).toBe(2);
      expect(t.err.join()).toContain("Its operator must set DBA_API_KEY");
      expect(t.out).toEqual([]);
      expect(t.dbaCalls).toEqual([]);
    }
    expect(asked.map(({ url }) => url)).toEqual(["https://x.test/v1/config", "https://x.test/v1/config"]);
    expect(asked.every(({ headers }) => !headers.has("authorization") && !headers.has("dpop"))).toBe(true);
  });

  it("token create --sealed waits through gate_pending with fresh DBA proofs, unseals, and writes ONLY the secret to stdout", async () => {
    const secret = "se_sealedtokenid123_secretvalue0123456789012345678901";
    const dpopSeen: string[] = [];
    let attempt = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/v1/config")) return Response.json({ devicebasedauth: { online_decisions: true } });
      attempt++;
      const h = new Headers(init.headers);
      dpopSeen.push(h.get("dpop") ?? "");
      const body = JSON.parse(String(init.body)) as { seal_to?: SealingPublicJwk; scopes: string[]; daily_cap_usd: number; expires_in_s: number };
      expect(body.seal_to).toMatchObject({ kty: "EC", crv: "P-256" });
      expect((body.seal_to as unknown as Record<string, unknown>).d).toBeUndefined();
      if (attempt === 2) throw new TypeError("fetch failed"); // a dropped connection doesn't end the wait
      if (attempt < 4) {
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
    expect(dpopSeen).toEqual(["proof_1", "proof_2", "proof_3", "proof_4"]);
  });

  it("does not keep trying a relay it never reached", async () => {
    const t = makeIo({ SUBETHA_URL: "https://x.test" });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/config")) return Response.json({ devicebasedauth: { online_decisions: true } });
      throw new TypeError("fetch failed");
    });
    const code = await main(["token", "create", "--dba", "--sealed", "--scopes", "publish:@alice/ops", "--daily-cap", "1", "--expires-s", "1800"], { ...t.io, fetch: fetchMock as unknown as typeof fetch }, async () => "");
    expect(code).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says why devicebasedauth.org refused", async () => {
    const t = makeIo({ SUBETHA_URL: "https://x.test" });
    const answer = { error: "forbidden", code: "dba_denied", message: "devicebasedauth.org did not allow it", dba_code: "forbidden", reasons: [["gate_required"], "forbidden"] };
    const io = { ...t.io, fetch: (async () => new Response(JSON.stringify(answer), { status: 403 })) as unknown as typeof fetch };
    expect(await main(["token", "create", "--dba", "--sealed", "--scopes", "publish:@alice/ops", "--daily-cap", "1", "--expires-s", "1800"], io, async () => "")).toBeGreaterThan(0);
    expect(t.err.join("\n")).toContain("did not allow it (forbidden, gate_required)");
  });

  it("subetha dba link supports terminal OIDC polling, --dba new account, and admin+dba link_code", async () => {
    // 1. Terminal OIDC polling (admin token only, no --dba)
    let pollN = 0;
    const oidcFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/v1/dba/link/start")) {
        expect(body).toEqual({ mode: "terminal" });
        return new Response(JSON.stringify({ url: "https://dba.test/approve?s=1", state: "st_1", mode: "terminal", expires_in: 600 }));
      }
      if (url.endsWith("/v1/dba/link/finish")) {
        expect(body).toEqual({ state: "st_1" });
        pollN++;
        if (pollN < 2) return new Response(JSON.stringify({ linked: false, pending: true, retry_after: 1, expires_in: 590 }), { status: 202 });
        return new Response(JSON.stringify({ linked: true, dba_account: "acct_dba_1" }));
      }
      return new Response(JSON.stringify({ linked: true, dba_account: "acct_dba_1" }));
    });
    const t1 = makeIo({ SUBETHA_URL: "https://x.test", SUBETHA_TOKEN: "se_admin" });
    expect(await main(["dba", "link", "--wait", "10"], { ...t1.io, fetch: oidcFetch as unknown as typeof fetch }, async () => "")).toBe(0);
    expect(t1.err[0]).toContain("https://dba.test/approve?s=1");
    expect(t1.out).toEqual(["linked acct_dba_1"]);

    // 2. DBA device creates & links a new account (no token, --dba --handle)
    let devN = 0;
    const devNewFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      expect(url).toBe("https://x.test/v1/dba/link");
      expect(new Headers(init.headers).get("authorization")).toBe("DBA cred_test");
      expect(JSON.parse(String(init.body))).toEqual({ handle: "alice" });
      devN++;
      if (devN === 1) return new Response(JSON.stringify({ error: "forbidden", code: "gate_pending", gate_request: { id: "gr_new" } }), { status: 403 });
      return new Response(JSON.stringify({ linked: true, created: true, account_id: "acct_1", handle: "alice", dba_account: "acct_dba_2" }), { status: 201 });
    });
    const t2 = makeIo({ SUBETHA_URL: "https://x.test" });
    expect(await main(["dba", "link", "--dba", "--handle", "alice", "--wait", "10"], { ...t2.io, fetch: devNewFetch as unknown as typeof fetch }, async () => "")).toBe(0);
    expect(t2.out[0]).toContain("created and linked @alice");
    expect(t2.err[0]).toContain("gr_new");

    // 3. Existing account + --dba mints one-time link_code with admin token and redeems with DBA device
    let codeN = 0;
    const devCodeFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const authH = new Headers(init.headers).get("authorization");
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/v1/dba/link/start")) {
        expect(authH).toBe("Bearer se_admin");
        expect(body).toEqual({ mode: "device" });
        return new Response(JSON.stringify({ link_code: "lnk_abc", mode: "device", expires_in: 600 }));
      }
      expect(url).toBe("https://x.test/v1/dba/link");
      expect(authH).toBe("DBA cred_test");
      expect(body).toEqual({ link_code: "lnk_abc" });
      codeN++;
      if (codeN === 1) return new Response(JSON.stringify({ error: "forbidden", code: "gate_pending", gate_request: { id: "gr_code" } }), { status: 403 });
      return new Response(JSON.stringify({ linked: true, created: false, account_id: "acct_2", handle: "bob", dba_account: "acct_dba_3" }));
    });
    const t3 = makeIo({ SUBETHA_URL: "https://x.test", SUBETHA_TOKEN: "se_admin" });
    expect(await main(["dba", "link", "--dba", "--wait", "10"], { ...t3.io, fetch: devCodeFetch as unknown as typeof fetch }, async () => "")).toBe(0);
    expect(t3.out).toEqual(["linked acct_dba_3 to @bob"]);
  });
});
