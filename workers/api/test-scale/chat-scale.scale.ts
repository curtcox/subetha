// CHAT_PLAN.md Phase 8 exit: a 1M-message channel loads and searches within targets.
//
// One channel gets SCALE_MESSAGES messages (default 1,000,000) spread over two years, a tenth of
// them thread replies, with a 90-day retention, so most are past it. Seeding goes through the
// production code a publish runs (applyChatEvent and the search outbox, a batch per transaction),
// and the TopicDO's own alarm work then moves everything past retention into R2 segments and
// sends the index to the workspace's SearchDO. Then the REST API is timed, end to end through
// the Worker, against the targets in CHAT_PLAN.md Phase 8 (local workerd, one run, medians).
//
//   pnpm --filter @subetha/api test:scale                     # 1M messages (several minutes)
//   CHAT_SCALE_MESSAGES=100000 pnpm --filter @subetha/api test:scale
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CHAT_MARKDOWN } from "@subetha/sdk/chat";
import { ulid } from "@subetha/sdk/protocol";
import type { Envelope } from "@subetha/sdk/protocol";
import type { Env } from "../src/types.ts";
import { applyChatEvent, chatMessage } from "../src/durable/topic-chat.ts";
import { queueSearchPut, SEARCH_INDEX_VERSION, searchDocOf } from "../src/durable/topic-search.ts";
import { auth, BASE, bootstrap } from "../test/helpers.ts";

const E = env as unknown as Env & { SCALE_MESSAGES?: string };
const N = Number(E.SCALE_MESSAGES ?? 1_000_000);
const DAY = 86400;
const SPAN_DAYS = 730;
const RETENTION_DAYS = 90;
const BATCH = 10_000;
const RUNS = 7;

/** Targets (milliseconds, median of RUNS) — CHAT_PLAN.md Phase 8. */
export const TARGETS = {
  history_latest: 100,
  history_archived: 250,
  permalink_archived: 250,
  search_recent: 250,
  search_rare: 250,
  search_relevant: 1000,
  search_mentions: 250,
} as const;

/** A small deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pseudo-words with a Zipf-ish frequency, so the index looks like a chat's. */
function vocabulary(rand: () => number, n = 5000): string[] {
  const syll = ["ka", "lo", "mi", "ren", "to", "sa", "vel", "qu", "dor", "ni", "pex", "ul", "bra", "zo", "fin", "ga", "ter", "on", "is", "ack"];
  const words = new Set<string>();
  while (words.size < n) {
    let w = "";
    for (let k = 1 + Math.floor(rand() * 3); k >= 0; k--) w += syll[Math.floor(rand() * syll.length)];
    words.add(w);
  }
  return [...words];
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function timed(fn: () => Promise<Response>, check?: (body: any) => void): Promise<number> {
  const t0 = performance.now();
  const r = await fn();
  const body = await r.json();
  const ms = performance.now() - t0;
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(body)}`);
  check?.(body);
  return ms;
}

describe(`a ${N.toLocaleString("en-US")}-message channel`, () => {
  it("loads history and permalinks, and searches, within the targets", { timeout: 3_600_000 }, async ({ annotate }) => {
    const owner = await bootstrap("scale", 100);
    const bob = await bootstrap("scale-bob", 5);
    const call = (token: string, method: string, path: string, body?: unknown) =>
      SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = (await (await call(owner.token, "POST", "/v1/chat/scale/invites", { max_uses: 5 })).json()) as { code: string };
    expect((await call(bob.token, "POST", "/v1/chat/scale/join", { code: inv.code, handle: "bob" })).status).toBe(201);
    const stub = E.TOPIC.get(E.TOPIC.idFromName("@scale/c_general"));

    // ---- seed ----
    const now = Math.floor(Date.now() / 1000);
    const t0 = Date.now();
    const authors = [
      { account: owner.account_id, handle: "scale", kind: "human" },
      { account: bob.account_id, handle: "bob", kind: "human" },
    ];
    const seeded = await runInDurableObject(stub, async (_o, state) => {
      const sql = state.storage.sql;
      const rand = rng(42);
      const vocab = vocabulary(rand);
      const zipf = () => vocab[Math.min(vocab.length - 1, Math.floor(Math.pow(rand(), 3) * vocab.length))]!;
      // New publishes number after the seeded messages.
      let seq = sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM messages").one().s ?? 0;
      const roots: string[] = [];
      const picks: { archived: string[]; rare: string[] } = { archived: [], rare: [] };
      for (let start = 0; start < N; start += BATCH) {
        state.storage.transactionSync(() => {
          for (let i = start; i < Math.min(N, start + BATCH); i++) {
            const time = now - SPAN_DAYS * DAY + Math.floor((i / N) * (SPAN_DAYS * DAY - DAY));
            const id = ulid(time * 1000);
            const words: string[] = [];
            for (let k = 8 + Math.floor(rand() * 18); k > 0; k--) words.push(zipf());
            if (rand() < 0.05) words.splice(Math.floor(rand() * words.length), 0, "deploy");
            const rare = rand() < 0.0001;
            if (rare) { words.push("zanzibar"); picks.rare.push(id); }
            const mention = rand() < 0.01;
            if (mention) words.unshift("@bob");
            const reply = roots.length > 0 && rand() < 0.1;
            const thread = reply ? roots[roots.length - 1 - Math.floor(rand() * Math.min(roots.length, 50))]! : undefined;
            const env: Envelope = {
              id, time, topic: "@scale/c_general", message: words.join(" "), content_type: CHAT_MARKDOWN,
              from: authors[i % 2]!, chat: { v: 1, kind: reply ? "reply" : "post", ...(thread ? { thread } : {}), ...(mention ? { mentions: ["bob"] } : {}) },
            } as unknown as Envelope;
            applyChatEvent(sql, env, ++seq, time + RETENTION_DAYS * DAY);
            const doc = searchDocOf("c_general", chatMessage(sql, "@scale/c_general", id)!);
            if (doc) queueSearchPut(sql, doc);
            if (!reply) { roots.push(id); if (roots.length > 200) roots.shift(); }
            if (time < now - 400 * DAY && i % Math.floor(N / 100) === Math.floor(N / 200)) picks.archived.push(id);
          }
        });
      }
      sql.exec("UPDATE sqlite_sequence SET seq = ? WHERE name = 'messages'", seq);
      sql.exec("INSERT INTO kv (k, v) VALUES ('search_index_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(SEARCH_INDEX_VERSION));
      return picks;
    });
    const seedMs = Date.now() - t0;

    // ---- the alarm's work: archive past retention, send the index ----
    const t1 = Date.now();
    const house = stub as unknown as { chatHousekeepingAt(n: number): Promise<void> };
    for (let pass = 0; ; pass++) {
      await house.chatHousekeepingAt(now);
      const left = await runInDurableObject(stub, async (_o, state) => ({
        due: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_messages WHERE expires < ?", now).one().n,
        outbox: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_search_outbox").one().n,
      }));
      if (!left.due && !left.outbox) break;
      if (pass > N / 1000) throw new Error(`housekeeping isn't converging: ${JSON.stringify(left)}`);
    }
    const archiveMs = Date.now() - t1;
    const stats = await runInDurableObject(stub, async (_o, state) => {
      const q = (s: string) => state.storage.sql.exec<{ n: number }>(s).one().n;
      return { hot: q("SELECT COUNT(*) AS n FROM chat_messages"), archived: q("SELECT COUNT(*) AS n FROM chat_archive"), segments: q("SELECT COUNT(*) AS n FROM chat_archive_segments"), bytes: q("SELECT COALESCE(SUM(bytes), 0) AS n FROM chat_archive_segments") };
    });
    const index = await E.SEARCH.get(E.SEARCH.idFromName("scale")).stats();
    expect(stats.hot + stats.archived).toBe(N);
    expect(index.docs).toBe(N);

    // ---- timings ----
    const base = "/v1/chat/scale/channels/general";
    const get = (path: string) => () => SELF.fetch(`${BASE}${path}`, { headers: auth(bob.token) });
    const runs = async (make: (i: number) => () => Promise<Response>, check?: (b: any) => void) => {
      const out: number[] = [];
      for (let i = 0; i < RUNS; i++) out.push(await timed(make(i), check));
      return out;
    };
    const ms = {
      history_latest: await runs(() => get(`${base}/messages?limit=50`), (b) => expect(b.messages).toHaveLength(50)),
      // A different place deep in the archive each time, so every run reads R2.
      history_archived: await runs((i) => get(`${base}/messages?limit=50&before=${seeded.archived[i * 3]}`), (b) => { expect(b.messages).toHaveLength(50); expect(b.messages[0].archived).toBe(true); }),
      permalink_archived: await runs((i) => get(`${base}/messages/${seeded.archived[i * 3 + 1]}`), (b) => expect(b.archived).toBe(true)),
      search_recent: await runs(() => get(`/v1/chat/scale/search?q=deploy&limit=20`), (b) => expect(b.results).toHaveLength(20)),
      search_rare: await runs(() => get(`/v1/chat/scale/search?q=zanzibar&limit=20`), (b) => expect(b.results.length).toBe(Math.min(20, seeded.rare.length))),
      search_relevant: await runs(() => get(`/v1/chat/scale/search?q=deploy&sort=relevant&limit=20`), (b) => expect(b.results).toHaveLength(20)),
      // About 10,000 messages mention @bob: newest first through doc_mentions.
      search_mentions: await runs(() => get(`/v1/chat/scale/search?q=mentions:me&limit=20`), (b) => expect(b.results).toHaveLength(20)),
    };
    const medians = Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(median(v))])) as Record<keyof typeof TARGETS, number>;
    const report = {
      messages: N, hot: stats.hot, archived: stats.archived, segments: stats.segments, archive_mb: +(stats.bytes / 1_048_576).toFixed(1),
      index_mb: +(index.bytes / 1_048_576).toFixed(1), seed_s: Math.round(seedMs / 1000), archive_and_index_s: Math.round(archiveMs / 1000),
      median_ms: medians, targets_ms: TARGETS,
    };
    await annotate(JSON.stringify(report));
    for (const k of Object.keys(TARGETS) as (keyof typeof TARGETS)[]) {
      expect(medians[k], `${k}: ${JSON.stringify(report)}`).toBeLessThanOrEqual(TARGETS[k]);
    }
  });
});
