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
//   pnpm --filter @subetha/api test:scale -- chat-load
//   CHAT_LOAD_MEMBERS=300 CHAT_LOAD_SUBSCRIBERS=200 pnpm --filter @subetha/api test:scale -- chat-load
//
// Local workerd, one process: it guards against regressions (a slow path, lost or reordered
// fan-out, limits that misfire), not production speed.
import { env, SELF } from "cloudflare:test";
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

/** Targets (milliseconds; messages a second) — CHAT_PLAN.md Phase 9. */
export const TARGETS = {
  publish_p50_ms: 150,
  publish_p95_ms: 400,
  delivery_p50_ms: 200,
  delivery_p95_ms: 500,
  burst_throughput_per_s: 40,
} as const;

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]!; };

type Member = { account_id: string; token: string; handle: string };

/** A dev account, each from its own address: the anonymous limit is per IP (60 a minute). */
async function account(handle: string, n: number): Promise<Member> {
  const r = await SELF.fetch(`${BASE}/v1/dev/bootstrap`, { method: "POST", headers: { "cf-connecting-ip": `10.9.${n >> 8}.${n & 255}` }, body: JSON.stringify({ secret: "test-secret", handle, credit_usd: 20 }) });
  if (r.status !== 201) throw new Error(`bootstrap: ${r.status} ${await r.text()}`);
  return r.json();
}

async function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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
        const m = await account(`load-m${i + k}`, i + k);
        const r = await call(m.token, "POST", "/v1/chat/load/join", { code: inv.code, handle: `m${i + k}` });
        if (r.status !== 201) throw new Error(`join: ${r.status} ${await r.text()}`);
        return { ...m, handle: `m${i + k}` };
      }))));
    }
    const watchers = await Promise.all(members.slice(0, SUBSCRIBERS).map((m) => watch(m.token, "@load/c_general")));

    const sent = new Map<string, number>();
    let n = 0;
    const post = async (m: Member, i: number) => {
      const mention = n++ % 10 === 0 ? ` @${members[(i + 1) % MEMBERS]!.handle}` : "";
      const start = performance.now();
      const r = await call(m.token, "POST", "/v1/chat/load/channels/general/messages", { message: `${m.handle} says ${n}${mention}` });
      const body = (await r.json()) as { id?: string };
      if (r.status !== 200 || !body.id) throw new Error(`post: ${r.status} ${JSON.stringify(body)}`);
      sent.set(body.id, start);
      return { id: body.id, ms: performance.now() - start };
    };
    const drain = async () => {
      const deadline = Date.now() + 60_000;
      while (watchers.some((w) => w.seen.size < sent.size) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const missing = watchers.map((w) => sent.size - w.seen.size);
      expect(missing.every((x) => x === 0), `missing per watcher: ${missing.join(",")}`).toBe(true);
      for (const w of watchers) expect(w.order).toEqual(watchers[0]!.order);
    };

    // ---- steady: an open loop at RATE a second ----
    const steadyIds: string[] = [];
    const publishMs: number[] = [];
    const total = RATE * STEADY_S;
    const t0 = performance.now();
    const inflight: Promise<void>[] = [];
    for (let i = 0; i < total; i++) {
      const due = t0 + (i * 1000) / RATE;
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      inflight.push(post(members[i % MEMBERS]!, i).then(({ id, ms }) => { steadyIds.push(id); publishMs.push(ms); }));
    }
    await Promise.all(inflight);
    await drain();
    const deliveryMs: number[] = [];
    for (const w of watchers) for (const id of steadyIds) deliveryMs.push(w.seen.get(id)! - sent.get(id)!);

    // ---- burst: everyone at once ----
    const before = sent.size;
    const t1 = performance.now();
    await Promise.all(members.map(async (m, i) => { for (let k = 0; k < PER_MEMBER; k++) await post(m, i); }));
    const burstS = (performance.now() - t1) / 1000;
    await drain();
    const drainedS = (performance.now() - t1) / 1000;
    const hist = (await (await call(owner.token, "GET", "/v1/chat/load/channels/general/messages?limit=100")).json()) as { messages: { id: string }[] };
    expect(hist.messages.map((m) => m.id)).toEqual(watchers[0]!.order.slice(-hist.messages.length));

    const measured = {
      publish_p50_ms: Math.round(pct(publishMs, 0.5)), publish_p95_ms: Math.round(pct(publishMs, 0.95)),
      delivery_p50_ms: Math.round(pct(deliveryMs, 0.5)), delivery_p95_ms: Math.round(pct(deliveryMs, 0.95)),
      burst_throughput_per_s: Math.round((sent.size - before) / burstS),
    };
    const report = {
      members: MEMBERS, watchers: SUBSCRIBERS, steady: { rate_per_s: RATE, posts: total }, burst: { posts: sent.size - before, s: +burstS.toFixed(1), drained_s: +drainedS.toFixed(1) },
      deliveries: watchers.reduce((a, w) => a + w.seen.size, 0), ...measured, targets: TARGETS,
    };
    await annotate(JSON.stringify(report));
    for (const k of ["publish_p50_ms", "publish_p95_ms", "delivery_p50_ms", "delivery_p95_ms"] as const) {
      expect(measured[k], `${k}: ${JSON.stringify(report)}`).toBeLessThanOrEqual(TARGETS[k]);
    }
    expect(measured.burst_throughput_per_s, JSON.stringify(report)).toBeGreaterThanOrEqual(TARGETS.burst_throughput_per_s);

    // ---- flood: one member sends far past their burst; the rest aren't held up ----
    const { humanBurst } = chatLimits(E);
    const flooder = members[MEMBERS - 1]!;
    const flood = await Promise.all(Array.from({ length: humanBurst + 50 }, (_, k) => call(flooder.token, "POST", "/v1/chat/load/channels/general/messages", { message: `spam ${k}` }).then(async (r) => { await r.body?.cancel(); return r.status; })));
    const ok = flood.filter((s) => s === 200).length;
    expect(flood.filter((s) => s !== 200 && s !== 429)).toEqual([]);
    // What's left of their burst after the earlier phases, plus what refilled meanwhile.
    expect(ok).toBeGreaterThanOrEqual(humanBurst - PER_MEMBER - Math.ceil(total / MEMBERS));
    expect(ok).toBeLessThan(flood.length);
    const others = await Promise.all(members.slice(0, 10).map((m) => call(m.token, "POST", "/v1/chat/load/channels/general/messages", { message: "still talking" }).then((r) => r.status)));
    expect(others).toEqual(Array(10).fill(200));
    for (const w of watchers) w.close();
    await annotate(JSON.stringify({ flood: { sent: flood.length, accepted: ok, refused: flood.length - ok } }));
  });
});
