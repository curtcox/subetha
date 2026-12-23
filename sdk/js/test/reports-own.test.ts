// Reporting problems with SubEtha itself: what is recorded of its requests, and `subetha report`.
import { describe, expect, it } from "vitest";
import { main, type Config } from "../src/cli.ts";
import { generateSealingKey, openSealed } from "../src/protocol/index.ts";
import { ownPath, ownReporter, watchFetch } from "../src/reports/own.ts";

const keys = await generateSealingKey();
const PLANTED = ["planted-topic", "alice", "planted message", "se_plantedtoken1234", "inv_plantedcode", "secret-room", "plantedflagvalue"];

describe("what is recorded of SubEtha's own requests", () => {
  it("keeps the API's words in a path and nothing that names a person's things", () => {
    expect(ownPath("/v1/topics/@alice/planted-topic")).toBe("/v1/topics/*/*");
    expect(ownPath("/v1/chat/acme/channels/secret-room/messages")).toBe("/v1/chat/*/channels/*/messages");
    expect(ownPath("/v1/dba/signin/finish")).toBe("/v1/dba/signin/finish");
    expect(ownPath("/doorbell")).toBe("/*");
  });

  it("records status and code, tells of failures, and leaves other sites and the answer alone", async () => {
    const r = ownReporter("Test", "1"), failed: string[] = [];
    const f = watchFetch(r, "https://x.test", (async (u: string) => {
      if (u.includes("down")) throw new TypeError("fetch failed");
      return u.includes("bad") ? Response.json({ error: "forbidden", code: "dba_denied" }, { status: 403 }) : Response.json({ ok: 1 });
    }) as typeof fetch, (path, status) => failed.push(`${path} ${status}`));
    await f("https://x.test/v1/account");
    expect(await (await f("https://x.test/v1/topics/bad", { method: "PUT" })).json()).toEqual({ error: "forbidden", code: "dba_denied" });
    await expect(f("https://x.test/v1/down")).rejects.toThrow("fetch failed");
    await f("https://other.test/v1/account");
    await f("https://x.test/v1/reports", { method: "POST" });
    expect(r.build().report.requests.map(({ t: _, ...q }) => q)).toEqual([
      { method: "GET", path: "/v1/account", status: 200 }, { method: "PUT", path: "/v1/topics/*", status: 403, code: "forbidden/dba_denied" }, { method: "GET", path: "/v1/*", code: "TypeError" },
    ]);
    expect(failed).toEqual(["/v1/topics/bad 403"]);
  });
});

/** Runs the CLI against a relay; `answers` are what the person types, or null when nobody is there. */
async function cli(argv: string[], answers: string[] | null, o: { status?: number; reports?: null; relayError?: string } = {}) {
  const out: string[] = [], err: string[] = [], asked: string[] = [], sent: { topic: string; sealed: string; device: string }[] = [], auth: (string | null)[] = [];
  const saved = new Map<string, string>();
  const relay = async (address: string, init: RequestInit = {}) => {
    const path = new URL(address).pathname;
    if (path === "/v1/config") return Response.json({ version: "abcd1234", reports: o.reports === null ? null : { topic: "@op/reports", key: keys.publicJwk, days: 14 } });
    if (path === "/v1/reports") {
      const b = JSON.parse(init.body as string);
      auth.push(new Headers(init.headers).get("authorization"));
      sent.push(b);
      return Response.json({ id: b.id, expires: 2_000_000_000 }, { status: 201 });
    }
    return Response.json({ error: "internal", message: o.relayError ?? "broke at @alice/planted-topic with inv_plantedcode" }, { status: o.status ?? 500 });
  };
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), env: { SUBETHA_URL: "https://x.test", SUBETHA_TOKEN: "se_plantedtoken1234" }, readConfig: async () => ({}) as Config, writeConfig: async () => {}, fetch: relay as unknown as typeof fetch,
    storage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) },
    ...(answers ? { ask: async (q: string) => { asked.push(q); expect(sent).toEqual([]); return answers.shift() ?? ""; } } : {}),
  }, async () => "");
  return { code, out: out.join("\n"), err: err.join("\n"), asked, sent, auth, saved };
}

describe("subetha report", () => {
  it("shows the exact report, asks, then sends it without the person's credential", async () => {
    const r = await cli(["report", "it", "hung"], ["y"]);
    expect(r.code, r.err).toBe(0);
    const text = await openSealed(keys.privateJwk, r.sent[0]!.sealed);
    expect(r.out).toContain(text);
    expect(JSON.parse(text)).toMatchObject({ app: "SubEtha CLI", version: "0.1.0-abcd1234", note: "it hung" });
    expect(r.err).toContain("Only the people who run x.test can read it, and it is deleted after 14 days");
    expect(r.auth).toEqual([null]);
    expect(r.out).toMatch(/The report number is R-[0-9A-Z]{12}/);
    expect([...r.saved.values()]).toEqual([r.sent[0]!.device]);
  });

  it("sends nothing unless the answer is yes", async () => {
    for (const a of [["n"], [""], ["maybe"]]) expect((await cli(["report", "x"], a)).sent).toEqual([]);
    expect((await cli(["report", "x"], null)).err).toContain("run it in a terminal");
    expect((await cli(["report", "x"], ["y"], { reports: null })).err).toContain("x.test takes no problem reports");
  });

  it("offers a report after a fault, with what happened and nothing it was given", async () => {
    const r = await cli(["pub", "@alice/planted-topic", "planted message", "--title", "plantedflagvalue"], ["y", "no idea", "y"]);
    expect(r.code).toBe(2);
    const text = await openSealed(keys.privateJwk, r.sent[0]!.sealed);
    expect(JSON.parse(text)).toMatchObject({ note: "no idea", steps: [{ what: "subetha pub", detail: { flags: "title" } }], errors: [{ message: "broke at [removed] with [removed]" }], requests: [{ status: 500, code: "internal" }] });
    for (const p of PLANTED) expect(text, p).not.toContain(p);
  });

  it("offers nothing for a refusal, a mistake, or when nobody is there", async () => {
    expect((await cli(["pub", "@alice/x", "hi"], ["y"], { status: 403 })).asked).toEqual([]);
    expect((await cli(["trace"], ["y"])).asked).toEqual([]);
    const alone = await cli(["pub", "@alice/x", "hi"], null);
    expect(alone.code).toBe(2);
    expect(alone.sent).toEqual([]);
  });
});
