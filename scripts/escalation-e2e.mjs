#!/usr/bin/env node
// Escalation end-to-end verification script for staging/live SubEtha deployments
// (docs/alerts.md, ^escalation-e2e-harness).
//
// Exercises the real delivery queue, escalation delays (after_s), acknowledgements,
// deadlines, expiry cancellation, traces, and unacknowledged dead-lettering using
// self-contained `topic` forwarding endpoints (no external webhook host or Twilio needed):
//   1. Dry-run escalation plan & X-Deadline pruning.
//   2. Early acknowledgement (idempotent POST /v1/ack) cancels queued escalation steps.
//   3. Unacknowledged escalation runs every delayed step, marks trace `unacknowledged`,
//      delivers forwarded alerts, and emits an `unacknowledged` dead-letter event.
//   4. Publisher expiry (`X-Expires`) cancels queued escalation steps past expiry.
//
// Usage:
//   SUBETHA_URL=https://staging.subetha.us SUBETHA_TOKEN=se_… \
//     node scripts/escalation-e2e.mjs [--handle me] [--delay1 2] [--delay2 5] [--timeout-ms 45000] [--keep-topics]
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) { out[a.slice(2)] = argv[i + 1]; i++; }
    else out[a.slice(2)] = "1";
  }
  return out;
}

export async function pollUntil(fn, { timeoutMs = 45_000, intervalMs = 500, label = "condition", sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last !== undefined && last !== null && last !== false) return last;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await sleep(intervalMs);
  }
}

export function validateDryRunPlans(fullPlan, prunedPlan, delay1, delay2) {
  const fullDelays = (fullPlan ?? []).map((d) => d.after_s).sort((a, b) => a - b);
  if (!fullDelays.includes(delay1) || !fullDelays.includes(delay2)) {
    throw new Error(`expected full dry-run plan to contain delays [${delay1}, ${delay2}], got ${JSON.stringify(fullDelays)}`);
  }
  const prunedDelays = (prunedPlan ?? []).map((d) => d.after_s).sort((a, b) => a - b);
  if (!prunedDelays.includes(delay1) || prunedDelays.includes(delay2)) {
    throw new Error(`expected deadline-pruned plan to keep ${delay1}s and drop ${delay2}s, got ${JSON.stringify(prunedDelays)}`);
  }
  return { full_delays: fullDelays, pruned_delays: prunedDelays };
}

export function isTraceAcked(trace, expectedSteps = 2) {
  const skipped = (trace?.events ?? []).filter((e) => e.result === "skipped: acked");
  return trace?.delivery?.state === "acknowledged" && trace?.ack?.via === "e2e" && skipped.length >= expectedSteps;
}

export function isTraceExhausted(trace, expectedSteps = 2) {
  const delivered = (trace?.events ?? []).filter((e) => e.result === "delivered");
  return trace?.delivery?.state === "unacknowledged" && delivered.length >= expectedSteps;
}

export function isTraceExpired(trace) {
  const skippedExpired = (trace?.events ?? []).filter((e) => e.result === "skipped: message expired");
  return (trace?.delivery?.pending ?? 1) === 0 && skippedExpired.length >= 1;
}

export async function runEscalationE2e({
  baseUrl,
  token,
  handle,
  delay1 = 2,
  delay2 = 5,
  timeoutMs = 45_000,
  pollIntervalMs = 500,
  keepTopics = false,
  runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowMs = () => Date.now(),
}) {
  if (!token) throw new Error("SUBETHA_TOKEN is required");
  if (!Number.isInteger(delay1) || !Number.isInteger(delay2) || delay1 < 1 || delay2 <= delay1) {
    throw new Error(`invalid delays: need integers 1 <= delay1 < delay2 (got ${delay1}, ${delay2})`);
  }
  const base = baseUrl.replace(/\/+$/, "");
  const authHeaders = { authorization: `Bearer ${token}` };

  async function api(path, init = {}) {
    const headers = { ...authHeaders, ...(init.headers ?? {}) };
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
    }
    const r = await fetchImpl(`${base}${path}`, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, ok: r.ok, data, text };
  }

  async function pollMessages(topic) {
    const r = await api(`/${topic}/json?poll=1`);
    if (!r.ok) throw new Error(`poll ${topic} failed (${r.status}): ${r.text}`);
    return r.text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((m) => m.event === "message");
  }

  let acctHandle = handle?.replace(/^@/, "");
  if (!acctHandle) {
    const acct = await api("/v1/account");
    if (!acct.ok || !acct.data?.handle) {
      throw new Error(`GET /v1/account failed (${acct.status}): ${acct.text}`);
    }
    acctHandle = acct.data.handle;
  }

  const prefix = `@${acctHandle}/esc_${runId}`;
  const topics = {
    source: `${prefix}_src`,
    step1: `${prefix}_s1`,
    step2: `${prefix}_s2`,
    dlq: `${prefix}_dlq`,
  };
  const createdEndpoints = [];
  const createdSubs = [];
  const createdTopics = [];

  const cleanup = async () => {
    for (const id of createdSubs.reverse()) {
      await api(`/v1/subscriptions/${id}`, { method: "DELETE" }).catch(() => {});
    }
    for (const id of createdEndpoints.reverse()) {
      await api(`/v1/endpoints/${id}`, { method: "DELETE" }).catch(() => {});
    }
    if (!keepTopics) {
      for (const t of createdTopics.reverse()) {
        await api(`/v1/topics/${t}`, { method: "DELETE" }).catch(() => {});
      }
    }
  };

  try {
    // Provision target topics and dead-letter topic first, then source topic with dead_letter policy.
    for (const t of [topics.step1, topics.step2, topics.dlq]) {
      const r = await api(`/v1/topics/${t}`, { method: "PUT", json: { policy: { retention_s: 3600 } } });
      if (!r.ok) throw new Error(`create topic ${t} failed (${r.status}): ${r.text}`);
      createdTopics.push(t);
    }
    const srcRes = await api(`/v1/topics/${topics.source}`, {
      method: "PUT",
      json: { policy: { retention_s: 3600, dead_letter: topics.dlq, dead_letter_on: ["failed", "unacknowledged"] } },
    });
    if (!srcRes.ok) throw new Error(`create source topic failed (${srcRes.status}): ${srcRes.text}`);
    createdTopics.push(topics.source);

    // Create topic-forwarding endpoints and delayed escalation subscriptions.
    for (const [label, target, after_s, min_priority] of [
      ["step1", topics.step1, delay1, 4],
      ["step2", topics.step2, delay2, 5],
    ]) {
      const ep = await api("/v1/endpoints", {
        method: "POST",
        json: { kind: "topic", address: target, name: `esc-${runId}-${label}` },
      });
      if (ep.status !== 201 || !ep.data?.id) throw new Error(`create endpoint ${label} failed (${ep.status}): ${ep.text}`);
      createdEndpoints.push(ep.data.id);

      const sub = await api("/v1/subscriptions", {
        method: "POST",
        json: { topic: topics.source, endpoint_id: ep.data.id, after_s, min_priority },
      });
      if (sub.status !== 201 || !sub.data?.id) throw new Error(`create subscription ${label} failed (${sub.status}): ${sub.text}`);
      createdSubs.push(sub.data.id);
    }

    // 1. Dry-run escalation plan + X-Deadline pruning.
    const dryFull = await api(`/${topics.source}`, {
      method: "POST",
      headers: { "X-Dry-Run": "1", "X-Priority": "5" },
      body: "dry-run escalation check",
    });
    if (!dryFull.ok) throw new Error(`dry-run failed (${dryFull.status}): ${dryFull.text}`);
    const dryPruned = await api(`/${topics.source}`, {
      method: "POST",
      headers: { "X-Dry-Run": "1", "X-Priority": "5", "X-Deadline": String(delay1 + 1) },
      body: "dry-run deadline check",
    });
    if (!dryPruned.ok) throw new Error(`deadline dry-run failed (${dryPruned.status}): ${dryPruned.text}`);
    const dryRunResult = validateDryRunPlans(dryFull.data.plan, dryPruned.data.plan, delay1, delay2);

    // 2. Early acknowledgement cancels queued escalation steps (and ack is idempotent).
    const ackBody = `ack-cancel-${runId}`;
    const ackPub = await api(`/${topics.source}`, {
      method: "POST",
      headers: { "X-Priority": "5", "X-Title": "Escalation ack check" },
      body: ackBody,
    });
    if (!ackPub.ok || !ackPub.data?.id) throw new Error(`publish ack test failed (${ackPub.status}): ${ackPub.text}`);
    const ack1 = await api("/v1/ack", { method: "POST", json: { topic: topics.source, id: ackPub.data.id, via: "e2e" } });
    if (!ack1.ok) throw new Error(`first ack failed (${ack1.status}): ${ack1.text}`);
    const ack2 = await api("/v1/ack", { method: "POST", json: { topic: topics.source, id: ackPub.data.id, via: "duplicate" } });
    if (!ack2.ok) throw new Error(`duplicate ack failed (${ack2.status}): ${ack2.text}`);

    const ackTrace = await pollUntil(async () => {
      const t = await api(`/v1/traces/${ackPub.data.id}?topic=${encodeURIComponent(topics.source)}`);
      return t.ok && isTraceAcked(t.data, 2) ? t.data : null;
    }, { timeoutMs, intervalMs: pollIntervalMs, label: "acked escalation trace", sleep });

    const step1AfterAck = await pollMessages(topics.step1);
    const step2AfterAck = await pollMessages(topics.step2);
    if (step1AfterAck.some((m) => m.message === ackBody) || step2AfterAck.some((m) => m.message === ackBody)) {
      throw new Error("acked message was unexpectedly delivered to an escalation target topic");
    }

    // 3. Unacknowledged escalation runs both delayed steps and emits an unacknowledged dead letter.
    const exhaustBody = `exhaust-${runId}`;
    const exhaustPub = await api(`/${topics.source}`, {
      method: "POST",
      headers: { "X-Priority": "5", "X-Title": "Escalation exhaust check" },
      body: exhaustBody,
    });
    if (!exhaustPub.ok || !exhaustPub.data?.id) throw new Error(`publish exhaust test failed (${exhaustPub.status}): ${exhaustPub.text}`);

    const exhaustTrace = await pollUntil(async () => {
      const t = await api(`/v1/traces/${exhaustPub.data.id}?topic=${encodeURIComponent(topics.source)}`);
      return t.ok && isTraceExhausted(t.data, 2) ? t.data : null;
    }, { timeoutMs, intervalMs: pollIntervalMs, label: "unacknowledged escalation trace", sleep });

    const step1Msgs = await pollUntil(async () => {
      const msgs = await pollMessages(topics.step1);
      return msgs.find((m) => m.message === exhaustBody) ?? null;
    }, { timeoutMs: Math.min(timeoutMs, 15_000), intervalMs: pollIntervalMs, label: "step1 forwarded alert", sleep });

    const step2Msgs = await pollUntil(async () => {
      const msgs = await pollMessages(topics.step2);
      return msgs.find((m) => m.message === exhaustBody) ?? null;
    }, { timeoutMs: Math.min(timeoutMs, 15_000), intervalMs: pollIntervalMs, label: "step2 forwarded alert", sleep });

    const dlEvent = await pollUntil(async () => {
      const msgs = await pollMessages(topics.dlq);
      return msgs.find((m) => {
        if (!Array.isArray(m.tags) || !m.tags.includes("dead-letter") || !m.tags.includes("unacknowledged")) return false;
        try {
          const payload = JSON.parse(m.message ?? "{}");
          return payload.id === exhaustPub.data.id && payload.reason === "unacknowledged";
        } catch {
          return false;
        }
      }) ?? null;
    }, { timeoutMs: Math.min(timeoutMs, 15_000), intervalMs: pollIntervalMs, label: "unacknowledged dead-letter event", sleep });

    // 4. Publisher expiry cancels queued escalation steps past X-Expires.
    const expiresAt = Math.floor(nowMs() / 1000) + 1;
    const expPub = await api(`/${topics.source}`, {
      method: "POST",
      headers: { "X-Priority": "5", "X-Title": "Escalation expiry check", "X-Expires": String(expiresAt) },
      body: `expire-${runId}`,
    });
    if (!expPub.ok || !expPub.data?.id) throw new Error(`publish expiry test failed (${expPub.status}): ${expPub.text}`);

    const expTrace = await pollUntil(async () => {
      const t = await api(`/v1/traces/${expPub.data.id}?topic=${encodeURIComponent(topics.source)}`);
      return t.ok && isTraceExpired(t.data) ? t.data : null;
    }, { timeoutMs, intervalMs: pollIntervalMs, label: "expired escalation trace", sleep });

    return {
      ok: true,
      base_url: base,
      topics,
      scenarios: {
        dry_run: dryRunResult,
        early_ack: { message_id: ackPub.data.id, ack_via: ackTrace.ack.via, delivery: ackTrace.delivery },
        exhausted: {
          message_id: exhaustPub.data.id,
          delivery: exhaustTrace.delivery,
          step1_id: step1Msgs.id,
          step2_id: step2Msgs.id,
          dead_letter_id: dlEvent.id,
        },
        expiry: { message_id: expPub.data.id, expires_at: expiresAt, delivery: expTrace.delivery },
      },
    };
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = process.env.SUBETHA_URL ?? "https://staging.subetha.us";
  const token = process.env.SUBETHA_TOKEN;
  runEscalationE2e({
    baseUrl,
    token,
    handle: args.handle,
    delay1: Number(args.delay1 ?? 2),
    delay2: Number(args.delay2 ?? 5),
    timeoutMs: Number(args["timeout-ms"] ?? 45_000),
    keepTopics: args["keep-topics"] === "1" || args["keep-topics"] === "true",
  })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
