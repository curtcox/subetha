#!/usr/bin/env node
// Load test runner (^load-tests-harness): S subscribers on one topic (or chat channel),
// P publishers sending N messages each. Measures publish latency, publish->receive latency,
// throughput, delivery ratio, and evaluates optional SLO pass/fail thresholds.
//
// Plain topic (NDJSON or WebSocket):
//   SUBETHA_URL=http://localhost:8787 SUBETHA_TOKEN=se_… node scripts/loadtest.mjs \
//     --topic @me/load --transport ws --subscribers 20 --publishers 5 --messages 50 \
//     --max-p95-ms 400 --max-delivery-p95-ms 500 --min-delivery-pct 99.5 --max-errors 0
//
// Chat channel mode:
//   SUBETHA_URL=http://localhost:8787 SUBETHA_TOKEN=se_… node scripts/loadtest.mjs \
//     --chat-workspace acme --channel load --transport ws --subscribers 20 --publishers 5 --messages 25
import { isMain, parseArgs, wait } from "./lib/cli.mjs";

/**
 * @typedef {{ p50: number | null, p95: number | null, p99: number | null }} Percentiles
 * @typedef {{ maxErrors?: number, maxP95Ms?: number, maxDeliveryP95Ms?: number, minRps?: number, minDeliveryPct?: number }} Slo
 */

/** @param {number[]} xs @param {number} p */
export function percentile(xs, p) {
  if (!xs.length) return null;
  const sorted = xs.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return +(sorted[idx] ?? 0).toFixed(1);
}

/** @param {number[]} xs @returns {Percentiles} */
const percentiles = (xs) => ({ p50: percentile(xs, 50), p95: percentile(xs, 95), p99: percentile(xs, 99) });

/**
 * @param {{
 *   topic: string, transport: string, subscribers: number, publishers: number, messages: number, elapsedS: number,
 *   pubLatencies: number[], recvLatencies: number[], delivered: number, errors: number,
 * }} run
 */
export function summarizeLoadRun({ topic, transport, subscribers, publishers, messages, elapsedS, pubLatencies, recvLatencies, delivered, errors }) {
  const expected = messages * subscribers;
  const deliveryPct = expected > 0 ? +((delivered / expected) * 100).toFixed(2) : 100;
  return {
    topic,
    transport,
    subscribers,
    publishers,
    messages,
    errors,
    elapsed_s: +elapsedS.toFixed(2),
    publish_rps: +(messages / Math.max(elapsedS, 0.001)).toFixed(1),
    publish_ms: percentiles(pubLatencies),
    delivered,
    expected,
    delivery_pct: deliveryPct,
    delivery_ms: percentiles(recvLatencies),
  };
}

/**
 * @param {{ errors: number, publish_rps: number, delivery_pct: number, publish_ms: Pick<Percentiles, "p95">, delivery_ms: Pick<Percentiles, "p95"> }} summary
 * @param {Slo} [slo]
 */
export function evaluateSlo(summary, slo = {}) {
  const failures = [];
  if (slo.maxErrors !== undefined && summary.errors > slo.maxErrors) {
    failures.push(`errors ${summary.errors} > max ${slo.maxErrors}`);
  }
  if (slo.maxP95Ms !== undefined && summary.publish_ms.p95 !== null && summary.publish_ms.p95 > slo.maxP95Ms) {
    failures.push(`publish p95 ${summary.publish_ms.p95}ms > max ${slo.maxP95Ms}ms`);
  }
  if (slo.maxDeliveryP95Ms !== undefined && summary.delivery_ms.p95 !== null && summary.delivery_ms.p95 > slo.maxDeliveryP95Ms) {
    failures.push(`delivery p95 ${summary.delivery_ms.p95}ms > max ${slo.maxDeliveryP95Ms}ms`);
  }
  if (slo.minRps !== undefined && summary.publish_rps < slo.minRps) {
    failures.push(`publish_rps ${summary.publish_rps} < min ${slo.minRps}`);
  }
  if (slo.minDeliveryPct !== undefined && summary.delivery_pct < slo.minDeliveryPct) {
    failures.push(`delivery_pct ${summary.delivery_pct}% < min ${slo.minDeliveryPct}%`);
  }
  return { ok: failures.length === 0, failures };
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const base = (process.env.SUBETHA_URL ?? "http://localhost:8787").replace(/\/$/, "");
  const token = process.env.SUBETHA_TOKEN;
  if (!token) throw new Error("set SUBETHA_TOKEN");
  const chatWs = args["chat-workspace"]?.replace(/^@/, "");
  const channel = args.channel?.replace(/^#/, "");
  const topic = chatWs && channel ? `@${chatWs}/c_${channel}` : (args.topic ?? "@me/load");
  const transport = args.transport === "ws" ? "ws" : "json";
  const S = Number(args.subscribers ?? 10);
  const P = Number(args.publishers ?? 4);
  const N = Number(args.messages ?? 25);
  const headers = { authorization: `Bearer ${token}` };

  /** @type {Map<string, number>} */
  const sent = new Map();
  /** @type {number[]} */
  const recvLatencies = [];
  /** @type {number[]} */
  const pubLatencies = [];
  let received = 0, errors = 0;
  /** @type {(() => void)[]} */
  const closers = [];

  /** @param {{ event?: string, message: string }} m */
  function recordMessage(m) {
    if (m.event !== "message") return;
    const t0 = sent.get(m.message);
    if (t0) recvLatencies.push(performance.now() - t0);
    received++;
  }

  async function subscriberJson() {
    const ctl = new AbortController();
    closers.push(() => ctl.abort());
    const r = await fetch(`${base}/${topic}/json`, { headers, signal: ctl.signal });
    if (!r.ok || !r.body) {
      errors++;
      if (errors < 5) console.error("sub failed", r.status, await r.text().catch(() => ""));
      return;
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          recordMessage(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
      }
    } catch { /* aborted */ }
  }

  /** @returns {Promise<void>} */
  function subscriberWs() {
    return new Promise((resolveDone) => {
      const wsBase = base.replace(/^http/, "ws");
      const authParam = Buffer.from(`Bearer ${token}`).toString("base64url");
      const ws = new WebSocket(`${wsBase}/${topic}/ws?auth=${authParam}`);
      closers.push(() => { try { ws.close(); } catch {} });
      ws.addEventListener("message", (e) => {
        try { recordMessage(JSON.parse(String(e.data))); } catch { /* ignore */ }
      });
      ws.addEventListener("error", () => { errors++; });
      ws.addEventListener("close", () => resolveDone());
    });
  }

  /** @param {number} p */
  async function publisher(p) {
    const url = chatWs && channel
      ? `${base}/v1/chat/${encodeURIComponent(chatWs)}/channels/${encodeURIComponent(channel)}/messages`
      : `${base}/${topic}`;
    for (let n = 0; n < N; n++) {
      const bodyText = `load ${p}-${n}-${Math.random().toString(36).slice(2)}`;
      const t0 = performance.now();
      sent.set(bodyText, t0);
      const r = chatWs && channel
        ? await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ message: bodyText }) })
        : await fetch(url, { method: "POST", headers, body: bodyText });
      pubLatencies.push(performance.now() - t0);
      if (!r.ok) { errors++; if (errors < 5) console.error(r.status, await r.text()); }
    }
  }

  const subs = Array.from({ length: S }, () => (transport === "ws" ? subscriberWs() : subscriberJson()));
  await wait(1500);
  const start = performance.now();
  await Promise.all(Array.from({ length: P }, (_, p) => publisher(p)));
  await wait(3000);
  const elapsedS = (performance.now() - start) / 1000;
  closers.forEach((fn) => fn());
  await Promise.allSettled(subs);

  const summary = summarizeLoadRun({
    topic, transport, subscribers: S, publishers: P, messages: P * N,
    elapsedS, pubLatencies, recvLatencies, delivered: received, errors,
  });
  /** @param {string} k */
  const num = (k) => (args[k] !== undefined ? Number(args[k]) : undefined);
  const slo = evaluateSlo(summary, {
    maxErrors: num("max-errors"),
    maxP95Ms: num("max-p95-ms"),
    maxDeliveryP95Ms: num("max-delivery-p95-ms"),
    minRps: num("min-rps"),
    minDeliveryPct: num("min-delivery-pct"),
  });
  console.log(JSON.stringify({ ...summary, slo_ok: slo.ok, ...(slo.failures.length ? { slo_failures: slo.failures } : {}) }, null, 2));
  if (!slo.ok) process.exit(1);
}

if (isMain(import.meta.url)) {
  runCli().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
