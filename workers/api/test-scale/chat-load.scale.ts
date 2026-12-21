// CHAT_PLAN.md Phase 9: a busy channel. LOAD_MEMBERS members (default 100) share #general and
// LOAD_SUBSCRIBERS of them (default 50) watch it over WebSocket, a tenth of the posts mentioning
// someone (so the workspace's inbox fan-out runs too). Three phases:
//
//   steady — LOAD_RATE posts a second (default 25) for 10 seconds, spread over the members:
//            publish and delivery latency (post sent → watcher has it) against TARGETS.
//   burst  — every member posts LOAD_MESSAGES (default 10) at once: throughput against TARGETS.
//   flood  — one member sends far past their burst: the relay holds them to it (429) while
//            everyone else's posts still go through.
//
// Throughout, every watcher must get every post, in the relay's order.
//
// The timed phases (steady, burst) run up to ATTEMPTS times, and the test passes on the first
// attempt that meets the targets. A shared CI runner sometimes stalls for a second, which wrecks
// one attempt's p95, and now and then stays slow for most of a minute; a real regression misses
// the targets on every attempt. So an unmeasured warm-up comes first (setup leaves work behind:
// fan-out, and an alarm on every new account 5 s on), and a steady retry waits for the workspace
// to settle and then STEADY_BACKOFF_S, longer each time, to get past a slow spell rather than
// land in it again. Loss and ordering are checked on every attempt, and every attempt's numbers
// are in the report.
//
//   pnpm --filter @subetha/api test:scale -- chat-load
//   CHAT_LOAD_MEMBERS=300 CHAT_LOAD_SUBSCRIBERS=200 pnpm --filter @subetha/api test:scale -- chat-load
//
// Local workerd, one process: it guards against regressions (a slow path, lost or reordered
// fan-out, limits that misfire), not production speed.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { chatLimits } from "../src/chat/limits.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap } from "../test/helpers.ts";

const E = env as unknown as Env & { LOAD_MEMBERS?: string; LOAD_SUBSCRIBERS?: string; LOAD_MESSAGES?: string; LOAD_RATE?: string };
const MEMBERS = Number(E.LOAD_MEMBERS ?? 100);
const SUBSCRIBERS = Math.min(MEMBERS, Number(E.LOAD_SUBSCRIBERS ?? 50));
const PER_MEMBER = Number(E.LOAD_MESSAGES ?? 10);
const RATE = Number(E.LOAD_RATE ?? 25);
const STEADY_S = 10;
const ATTEMPTS = 5;
/** Seconds a steady attempt waits first: 100 in all, past the longest slow spell CI has shown (~40). */
const STEADY_BACKOFF_S = [0, 10, 20, 30, 40];
const WARMUP_S = 2;

/** Targets (milliseconds; messages a second) — CHAT_PLAN.md Phase 9. */
export const TARGETS = {
  publish_p50_ms: 150,
  publish_p95_ms: 400,
  delivery_p50_ms: 200,
  delivery_p95_ms: 500,
  burst_throughput_per_s: 40,
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]!; };

type Member = { account_id: string; token: string; handle: string };


async function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}

/**
 * Waits for the workspace to catch up with the channel: every post in its room log, every mention
 * in the mentioned member's inbox, and then a second with nothing changing. The topic hands each
 * post to the workspace in the background (waitUntil), and under load that fan-out runs well
 * behind the posts; work still running when the test file ends is cut off mid-call
 * (EnvironmentTeardownError), which vitest reports as an error of the run.
 */
async function settle(workspace: string, posts: string[], mentions: string[]) {
  const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName(workspace));
  const look = () => runInDurableObject(stub, (_o, state) => {
    const sql = state.storage.sql;
    const logged = new Set(sql.exec<{ id: string }>("SELECT id FROM room_log").toArray().map((r) => r.id));
    const notified = new Set(sql.exec<{ id: string }>("SELECT message_id AS id FROM notifications").toArray().map((r) => r.id));
    const acked = sql.exec<{ n: number }>("SELECT COALESCE(SUM(acked), 0) AS n FROM notifications").one().n;
    return { behind: posts.filter((id) => !logged.has(id)).length + mentions.filter((id) => !notified.has(id)).length, mark: `${logged.size}/${notified.size}/${acked}` };
  });
  const deadline = Date.now() + 120_000;
  let s = await look();
  while (s.behind > 0 && Date.now() < deadline) { await sleep(100); s = await look(); }
  expect(s.behind, "posts and mentions the workspace hadn't caught up with").toBe(0);
  for (let quiet = 0; quiet < 10 && Date.now() < deadline;) {
    await sleep(100);
    const next = await look();
    quiet = next.mark === s.mark ? quiet + 1 : 0;
    s = next;
  }
}

/** A watcher on the channel's topic: when each message arrived, and in what order. */
async function watch(token: string, topic: string) {
  const r = await SELF.fetch(`${BASE}/${topic}/ws`, { headers: auth(token, { upgrade: "websocket" }) });
  if (r.status !== 101) throw new Error(`watch: ${r.status} ${await r.text()}`);
  const ws = r.webSocket!;
  ws.accept();
  const seen = new Map<string, number>();
  const order: string[] = [];
  let opened!: () => void;
  const open = new Promise<void>((res) => { opened = res; });
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data as string) as { event?: string; id?: string; chat?: { kind?: string } };
    if (m.event === "open") opened();
    if (m.event === "message" && m.id && m.chat?.kind === "post" && !seen.has(m.id)) { seen.set(m.id, performance.now()); order.push(m.id); }
  });
  await open;
  return { seen, order, close: () => ws.close() };
}

describe(`a busy channel: ${MEMBERS} members, ${SUBSCRIBERS} watching`, () => {
  it("delivers every post to every watcher, in order, within the targets, and holds a flooder to their burst", { timeout: 1_800_000 }, async ({ annotate }) => {
    const owner = await bootstrap("load", 100);
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = (await (await call(owner.token, "POST", "/v1/chat/load/invites", { max_uses: MEMBERS + 1 })).json()) as { code: string };
    const members: Member[] = [];
    for (let i = 0; i < MEMBERS; i += 20) {
      members.push(...(await Promise.all(Array.from({ length: Math.min(20, MEMBERS - i) }, async (_, k) => {
        const m = await bootstrap(`load-m${i + k}`, 20);
        const r = await call(m.token, "POST", "/v1/chat/load/join", { code: inv.code, handle: `m${i + k}` });
        if (r.status !== 201) throw new Error(`join: ${r.status} ${await r.text()}`);
        return { ...m, handle: `m${i + k}` };
      }))));
    }
    const watchers = await Promise.all(members.slice(0, SUBSCRIBERS).map((m) => watch(m.token, "@load/c_general")));

    const sent = new Map<string, number>();
    const mentioned: string[] = [];
    const postsBy = new Map<string, number>();
    let n = 0;
    const post = async (m: Member, i: number) => {
      const mention = n++ % 10 === 0 ? ` @${members[(i + 1) % MEMBERS]!.handle}` : "";
      const start = performance.now();
      const r = await call(m.token, "POST", "/v1/chat/load/channels/general/messages", { message: `${m.handle} says ${n}${mention}` });
      const body = (await r.json()) as { id?: string };
      if (r.status !== 200 || !body.id) throw new Error(`post: ${r.status} ${JSON.stringify(body)}`);
      sent.set(body.id, start);
      if (mention) mentioned.push(body.id);
      postsBy.set(m.handle, (postsBy.get(m.handle) ?? 0) + 1);
      return { id: body.id, ms: performance.now() - start };
    };
    const drain = async () => {
      const deadline = Date.now() + 60_000;
      while (watchers.some((w) => w.seen.size < sent.size) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const missing = watchers.map((w) => sent.size - w.seen.size);
      expect(missing.every((x) => x === 0), `missing per watcher: ${missing.join(",")}`).toBe(true);
      for (const w of watchers) expect(w.order).toEqual(watchers[0]!.order);
    };

    // An open loop at RATE a second for `seconds`: when each post went out and how long it took.
    const openLoop = async (seconds: number) => {
      const ids: string[] = [];
      const publishMs: number[] = [];
      const t0 = performance.now();
      const inflight: Promise<void>[] = [];
      for (let i = 0; i < RATE * seconds; i++) {
        const due = t0 + (i * 1000) / RATE;
        const wait = due - performance.now();
        if (wait > 0) await sleep(wait);
        inflight.push(post(members[i % MEMBERS]!, i).then(({ id, ms }) => { ids.push(id); publishMs.push(ms); }));
      }
      await Promise.all(inflight);
      await drain();
      return { ids, publishMs };
    };

    // ---- warm-up: unmeasured, so the first timed attempt doesn't pay for setup ----
    await openLoop(WARMUP_S);
    await settle("load", [...sent.keys()], mentioned);

    // ---- steady: an open loop at RATE a second ----
    const total = RATE * STEADY_S;
    type Latency = { publish_p50_ms: number; publish_p95_ms: number; delivery_p50_ms: number; delivery_p95_ms: number };
    const latencyKeys = ["publish_p50_ms", "publish_p95_ms", "delivery_p50_ms", "delivery_p95_ms"] as const;
    const steadyRuns: Latency[] = [];
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await settle("load", [...sent.keys()], mentioned);
        await sleep(STEADY_BACKOFF_S[attempt]! * 1000);
      }
      const { ids: steadyIds, publishMs } = await openLoop(STEADY_S);
      const deliveryMs: number[] = [];
      for (const w of watchers) for (const id of steadyIds) deliveryMs.push(w.seen.get(id)! - sent.get(id)!);
      steadyRuns.push({
        publish_p50_ms: Math.round(pct(publishMs, 0.5)), publish_p95_ms: Math.round(pct(publishMs, 0.95)),
        delivery_p50_ms: Math.round(pct(deliveryMs, 0.5)), delivery_p95_ms: Math.round(pct(deliveryMs, 0.95)),
      });
      if (latencyKeys.every((k) => steadyRuns.at(-1)![k] <= TARGETS[k])) break;
    }
    const steady = steadyRuns.find((r) => latencyKeys.every((k) => r[k] <= TARGETS[k])) ?? steadyRuns.at(-1)!;

    // ---- burst: everyone at once ----
    // Each burst takes PER_MEMBER posts from every member's bucket; a retry first waits long enough
    // for that many to refill at the default rate of one a second.
    const burstRuns: { posts: number; s: number; drained_s: number; throughput_per_s: number }[] = [];
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep((PER_MEMBER + 2) * 1000);
      const before = sent.size;
      const t1 = performance.now();
      await Promise.all(members.map(async (m, i) => { for (let k = 0; k < PER_MEMBER; k++) await post(m, i); }));
      const burstS = (performance.now() - t1) / 1000;
      await drain();
      const drainedS = (performance.now() - t1) / 1000;
      const posts = sent.size - before;
      burstRuns.push({ posts, s: +burstS.toFixed(1), drained_s: +drainedS.toFixed(1), throughput_per_s: Math.round(posts / burstS) });
      if (burstRuns.at(-1)!.throughput_per_s >= TARGETS.burst_throughput_per_s) break;
    }
    const burst = burstRuns.find((r) => r.throughput_per_s >= TARGETS.burst_throughput_per_s) ?? burstRuns.at(-1)!;
    const hist = (await (await call(owner.token, "GET", "/v1/chat/load/channels/general/messages?limit=100")).json()) as { messages: { id: string }[] };
    expect(hist.messages.map((m) => m.id)).toEqual(watchers[0]!.order.slice(-hist.messages.length));

    const measured = { ...steady, burst_throughput_per_s: burst.throughput_per_s };
    const report = {
      members: MEMBERS, watchers: SUBSCRIBERS, steady: { rate_per_s: RATE, posts: total }, burst,
      deliveries: watchers.reduce((a, w) => a + w.seen.size, 0), ...measured, targets: TARGETS,
      attempts: { steady: steadyRuns, burst: burstRuns },
    };
    await annotate(JSON.stringify(report));
    for (const k of latencyKeys) {
      expect(measured[k], `${k}: ${JSON.stringify(report)}`).toBeLessThanOrEqual(TARGETS[k]);
    }
    expect(measured.burst_throughput_per_s, JSON.stringify(report)).toBeGreaterThanOrEqual(TARGETS.burst_throughput_per_s);

    // ---- flood: one member sends far past their burst; the rest aren't held up ----
    const { humanBurst } = chatLimits(E);
    const flooder = members[MEMBERS - 1]!;
    const extra: string[] = [];
    const unexpected: string[] = [];
    const postStatus = (m: Member, message: string) => call(m.token, "POST", "/v1/chat/load/channels/general/messages", { message }).then(async (r) => {
      if (r.status === 200) extra.push(((await r.json()) as { id: string }).id);
      else if (r.status === 429) await r.body?.cancel();
      else unexpected.push(`${m.handle} ${r.status} ${(await r.text()).slice(0, 300)}`);
      return r.status;
    });
    const flood = await Promise.all(Array.from({ length: humanBurst + 50 }, (_, k) => postStatus(flooder, `spam ${k}`)));
    const ok = flood.filter((s) => s === 200).length;
    expect(flood.filter((s) => s !== 200 && s !== 429), unexpected.join("\n")).toEqual([]);
    // At least what's left of their burst after their earlier posts (refills only add to it).
    expect(ok).toBeGreaterThanOrEqual(humanBurst - (postsBy.get(flooder.handle) ?? 0));
    expect(ok).toBeLessThan(flood.length);
    const others = await Promise.all(members.slice(0, 10).map((m) => postStatus(m, "still talking")));
    expect(others, unexpected.join("\n")).toEqual(Array(10).fill(200));
    for (const w of watchers) w.close();
    await settle("load", [...sent.keys(), ...extra], mentioned);
    await annotate(JSON.stringify({ flood: { sent: flood.length, accepted: ok, refused: flood.length - ok } }));
  });
});
