// CHAT_SEARCH_PLAN.md Phase 5: search across workspaces at 10 and 50 workspaces, to fix
// MAX_SEARCH_WORKSPACES. One member is in FANOUT_WORKSPACES workspaces (default the limit + 5),
// each with FANOUT_DOCS indexed messages in #general (default 5,000). Times GET /v1/chat/search
// newest first and by relevance, first and second pages, over 10 workspaces (in:@ each) and over
// all of them (the limit; the rest are skipped as too_many).
//
//   pnpm --filter @subetha/api test:scale -- chat-fanout
//   CHAT_FANOUT_DOCS=50000 pnpm --filter @subetha/api test:scale -- chat-fanout
//
// Local workerd, one process: Durable Objects that would run in parallel on separate machines
// share one thread here, so this is an upper bound that guards against regressions, not a
// production latency.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ulid } from "@subetha/sdk/protocol";
import { MAX_SEARCH_WORKSPACES } from "../src/chat/history.ts";
import type { SearchDoc } from "../src/durable/topic-search.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap } from "../test/helpers.ts";

const E = env as unknown as Env & { FANOUT_WORKSPACES?: string; FANOUT_DOCS?: string };
const WORKSPACES = Number(E.FANOUT_WORKSPACES || MAX_SEARCH_WORKSPACES + 5);
const DOCS = Number(E.FANOUT_DOCS || 5000);
const RUNS = 7;
const DAY = 86400;

/** Targets (milliseconds, median of RUNS) — CHAT_SEARCH_PLAN.md Phase 5. */
export const TARGETS = {
  ws10_recent: 250,
  ws10_relevant: 500,
  ws50_recent: 1000,
  ws50_recent_page2: 1000,
  ws50_relevant: 1500,
} as const;

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe(`search across ${WORKSPACES} workspaces of ${DOCS.toLocaleString("en-US")} messages`, () => {
  it("answers within the targets, and skips workspaces past the limit", { timeout: 3_600_000 }, async ({ annotate }) => {
    const seeker = await bootstrap("fanseek", 5);
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json()) as any };
    };
    const handles = Array.from({ length: WORKSPACES }, (_, i) => `fanws${String(i).padStart(3, "0")}`);

    // ---- workspaces, each with its index seeded directly ----
    const t0 = Date.now();
    const rand = rng(7);
    const vocab = Array.from({ length: 3000 }, (_, i) => `w${(i * 7919).toString(36)}`);
    const zipf = () => vocab[Math.min(vocab.length - 1, Math.floor(Math.pow(rand(), 3) * vocab.length))]!;
    const now = Math.floor(Date.now() / 1000);
    for (const ws of handles) {
      const owner = await bootstrap(ws, 20);
      expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
      const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 1 });
      expect((await call(seeker.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "seeker" })).status).toBe(201);
      const search = E.SEARCH.get(E.SEARCH.idFromName(ws));
      for (let start = 0; start < DOCS; start += 500) {
        const ops = Array.from({ length: Math.min(500, DOCS - start) }, (_, k) => {
          const time = now - 365 * DAY + Math.floor(rand() * 365 * DAY);
          const words = Array.from({ length: 8 + Math.floor(rand() * 18) }, zipf);
          if (rand() < 0.05) words.splice(Math.floor(rand() * words.length), 0, "deploy");
          const doc: SearchDoc = { id: ulid(time * 1000), room: "c_general", kind: "post", author: owner.account_id, handle: ws, time, text: words.join(" "), flags: 0 };
          return { op: "put" as const, doc, k };
        }).map(({ op, doc }) => ({ op, doc }));
        const r = await search.index(owner.account_id, ops);
        expect(r.ok).toBe(true);
      }
    }
    const seedMs = Date.now() - t0;

    // ---- timings ----
    const runs = async (path: () => string, check: (b: any) => void) => {
      const out: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const p = path();
        const t = performance.now();
        const r = await call(seeker.token, "GET", p);
        out.push(performance.now() - t);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        check(r.body);
      }
      return out;
    };
    const ten = handles.slice(0, 10).map((w) => `in:@${w}`).join(" ");
    const q = (s: string, extra = "") => `/v1/chat/search?q=${encodeURIComponent(s)}&limit=20${extra}`;
    const first = (await call(seeker.token, "GET", q("deploy"))).body;
    const limit = Math.min(WORKSPACES, MAX_SEARCH_WORKSPACES);
    expect(first.searched).toHaveLength(limit);
    expect(first.skipped).toEqual(handles.slice(limit).map((workspace) => ({ workspace, reason: "too_many" })));
    expect(first.results).toHaveLength(20);
    const ms = {
      ws10_recent: await runs(() => q(`deploy ${ten}`), (b) => { expect(b.results).toHaveLength(20); expect(b.searched).toHaveLength(10); }),
      ws10_relevant: await runs(() => q(`deploy ${ten}`, "&sort=relevant"), (b) => expect(b.results).toHaveLength(20)),
      ws50_recent: await runs(() => q("deploy"), (b) => expect(b.searched).toHaveLength(limit)),
      ws50_recent_page2: await runs(() => q("deploy", `&cursor=${first.cursor}`), (b) => expect(b.results).toHaveLength(20)),
      ws50_relevant: await runs(() => q("deploy", "&sort=relevant"), (b) => expect(b.results).toHaveLength(20)),
    };
    const medians = Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(median(v))])) as Record<keyof typeof TARGETS, number>;
    const report = { workspaces: WORKSPACES, limit, docs_each: DOCS, seed_s: Math.round(seedMs / 1000), median_ms: medians, max_ms: Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(Math.max(...v))])), targets_ms: TARGETS };
    await annotate(JSON.stringify(report));
    console.log(JSON.stringify(report));
    for (const k of Object.keys(TARGETS) as (keyof typeof TARGETS)[]) {
      expect(medians[k], `${k}: ${JSON.stringify(report)}`).toBeLessThanOrEqual(TARGETS[k]);
    }
  });
});
