import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { isTraceAcked, isTraceExhausted, isTraceExpired, parseArgs, pollUntil, runEscalationE2e, validateDryRunPlans } from "../../../scripts/escalation-e2e.mjs";

describe("staging escalation E2E runner (^escalation-e2e-harness)", () => {
  it("parses CLI flags and validates dry-run & trace predicates", () => {
    expect(parseArgs(["--handle", "alice", "--delay1=3", "--delay2", "6", "--keep-topics"])).toEqual({
      handle: "alice",
      delay1: "3",
      delay2: "6",
      "keep-topics": "1",
    });

    expect(validateDryRunPlans([{ after_s: 2 }, { after_s: 5 }], [{ after_s: 2 }], 2, 5)).toEqual({
      full_delays: [2, 5],
      pruned_delays: [2],
    });
    expect(() => validateDryRunPlans([{ after_s: 2 }], [{ after_s: 2 }], 2, 5)).toThrow(/full dry-run plan/);
    expect(() => validateDryRunPlans([{ after_s: 2 }, { after_s: 5 }], [{ after_s: 2 }, { after_s: 5 }], 2, 5)).toThrow(/deadline-pruned/);

    expect(isTraceAcked({ ack: { via: "e2e" }, delivery: { state: "acknowledged" }, events: [{ result: "skipped: acked" }, { result: "skipped: acked" }] }, 2)).toBe(true);
    expect(isTraceAcked({ ack: { via: "duplicate" }, delivery: { state: "acknowledged" }, events: [{ result: "skipped: acked" }, { result: "skipped: acked" }] }, 2)).toBe(false);
    expect(isTraceExhausted({ delivery: { state: "unacknowledged" }, events: [{ result: "delivered" }, { result: "delivered" }] }, 2)).toBe(true);
    expect(isTraceExpired({ delivery: { pending: 0 }, events: [{ result: "skipped: message expired" }] })).toBe(true);
  });

  it("pollUntil retries until truthy and throws on timeout", async () => {
    let n = 0;
    const res = await pollUntil(() => (++n >= 3 ? "ready" : null), { timeoutMs: 100, intervalMs: 1, sleep: async () => {} });
    expect(res).toBe("ready");
    await expect(pollUntil(() => null, { timeoutMs: 0, intervalMs: 1, label: "never", sleep: async () => {} })).rejects.toThrow(/waiting for never/);
  });

  it("runs all 4 escalation scenarios end to end and cleans up created resources", async () => {
    const topics = new Map<string, { policy: Record<string, unknown>; messages: Record<string, unknown>[] }>();
    const endpoints = new Map<string, { id: string; kind: string; address: string }>();
    const subs = new Map<string, { id: string; topic: string; endpoint_id: string; after_s: number; min_priority: number }>();
    const traces = new Map<string, { ack: { via: string; time: number } | null; delivery: Record<string, unknown>; events: Record<string, unknown>[]; expires?: number; body: string; topic: string }>();
    const deleted: string[] = [];
    let seq = 0;
    const fakeNow = 1_700_000_000_000;

    const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    const fetchImpl: typeof fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers);
      const path = url.pathname;

      if (method === "GET" && path === "/v1/account") {
        return jsonRes({ handle: "staging_test" });
      }
      if (method === "PUT" && path.startsWith("/v1/topics/")) {
        const name = decodeURIComponent(path.slice("/v1/topics/".length));
        const body = JSON.parse(String(init.body ?? "{}")) as { policy?: Record<string, unknown> };
        topics.set(name, { policy: body.policy ?? {}, messages: [] });
        return jsonRes({ name, policy: body.policy ?? {} }, 201);
      }
      if (method === "DELETE" && path.startsWith("/v1/topics/")) {
        const name = decodeURIComponent(path.slice("/v1/topics/".length));
        topics.delete(name);
        deleted.push(`topic:${name}`);
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/endpoints") {
        const body = JSON.parse(String(init.body ?? "{}")) as { kind: string; address: string };
        const id = `ep_${++seq}`;
        endpoints.set(id, { id, kind: body.kind, address: body.address });
        return jsonRes({ id, kind: body.kind, address: body.address, verified: true }, 201);
      }
      if (method === "DELETE" && path.startsWith("/v1/endpoints/")) {
        const id = path.slice("/v1/endpoints/".length);
        endpoints.delete(id);
        deleted.push(`ep:${id}`);
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/subscriptions") {
        const body = JSON.parse(String(init.body ?? "{}")) as { topic: string; endpoint_id: string; after_s: number; min_priority: number };
        const id = `sub_${++seq}`;
        subs.set(id, { id, ...body });
        return jsonRes({ id, ...body }, 201);
      }
      if (method === "DELETE" && path.startsWith("/v1/subscriptions/")) {
        const id = path.slice("/v1/subscriptions/".length);
        subs.delete(id);
        deleted.push(`sub:${id}`);
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/ack") {
        const body = JSON.parse(String(init.body ?? "{}")) as { topic: string; id: string; via?: string };
        const t = traces.get(`${body.topic}:${body.id}`);
        if (!t) return jsonRes({ error: "not_found" }, 404);
        if (!t.ack) {
          t.ack = { via: body.via ?? "http", time: fakeNow };
          t.delivery = { state: "acknowledged", delivered: 0, pending: 0, failed: 0, skipped: 2, not_sent: 0 };
          t.events = [{ transport: "topic", result: "skipped: acked" }, { transport: "topic", result: "skipped: acked" }];
        }
        return jsonRes({ acked: true });
      }
      if (method === "GET" && path.startsWith("/v1/traces/")) {
        const id = path.slice("/v1/traces/".length);
        const topic = url.searchParams.get("topic") ?? "";
        const t = traces.get(`${topic}:${id}`);
        if (!t) return jsonRes({ error: "not_found" }, 404);
        // Simulate delayed queue execution on trace poll for unacked / expired publishes.
        if (!t.ack && t.delivery.state === "pending") {
          if (t.expires !== undefined) {
            t.delivery = { state: "undelivered", delivered: 0, pending: 0, failed: 0, skipped: 2, not_sent: 0 };
            t.events = [
              { transport: "topic", result: "skipped: message expired" },
              { transport: "topic", result: "skipped: message expired" },
            ];
          } else {
            const topicSubs = [...subs.values()].filter((s) => s.topic === t.topic);
            for (const s of topicSubs) {
              const ep = endpoints.get(s.endpoint_id);
              if (ep) topics.get(ep.address)?.messages.push({ id: `fwd_${++seq}`, event: "message", topic: ep.address, message: t.body });
            }
            const dlq = topics.get(t.topic)?.policy.dead_letter as string | undefined;
            if (dlq) {
              topics.get(dlq)?.messages.push({
                id: `dl_${++seq}`,
                event: "message",
                topic: dlq,
                tags: ["dead-letter", "unacknowledged"],
                message: JSON.stringify({ topic: t.topic, id, reason: "unacknowledged", steps: 2, delivered: 2, suppressed: 0 }),
              });
            }
            t.delivery = { state: "unacknowledged", delivered: 2, pending: 0, failed: 0, skipped: 0, not_sent: 0 };
            t.events = [{ transport: "topic", result: "delivered" }, { transport: "topic", result: "delivered" }];
          }
        }
        return jsonRes({ ack: t.ack, delivery: t.delivery, events: t.events });
      }
      if (method === "GET" && path.endsWith("/json")) {
        const topic = decodeURIComponent(path.slice(1, -"/json".length));
        const msgs = topics.get(topic)?.messages ?? [];
        return new Response(msgs.map((m) => JSON.stringify(m)).join("\n") + (msgs.length ? "\n" : ""), { status: 200 });
      }
      if (method === "POST" && path.startsWith("/@")) {
        const topic = decodeURIComponent(path.slice(1));
        const topicSubs = [...subs.values()].filter((s) => s.topic === topic);
        const deadline = headers.get("x-deadline") ? Number(headers.get("x-deadline")) : undefined;
        const plan = topicSubs
          .filter((s) => deadline === undefined || s.after_s < deadline)
          .map((s) => ({ transport: "topic", after_s: s.after_s, cost_micros: 100 }));
        if (headers.get("x-dry-run") === "1") {
          return jsonRes({ dry_run: true, plan });
        }
        const id = `msg_${++seq}`;
        const expires = headers.get("x-expires") ? Number(headers.get("x-expires")) : undefined;
        traces.set(`${topic}:${id}`, {
          ack: null,
          delivery: { state: "pending", delivered: 0, pending: plan.length, failed: 0, skipped: 0, not_sent: 0 },
          events: [],
          expires,
          body: String(init.body ?? ""),
          topic,
        });
        return jsonRes({ id, topic, plan });
      }
      return jsonRes({ error: `unhandled ${method} ${path}` }, 404);
    };

    const result = await runEscalationE2e({
      baseUrl: "https://staging.subetha.us",
      token: "se_test",
      delay1: 2,
      delay2: 5,
      timeoutMs: 2_000,
      pollIntervalMs: 1,
      runId: "unit1",
      fetchImpl,
      sleep: async () => {},
      nowMs: () => fakeNow,
    });

    expect(result.ok).toBe(true);
    expect(result.scenarios.dry_run).toEqual({ full_delays: [2, 5], pruned_delays: [2] });
    expect(result.scenarios.early_ack.ack_via).toBe("e2e");
    expect(result.scenarios.exhausted.delivery.state).toBe("unacknowledged");
    expect(result.scenarios.exhausted.dead_letter_id).toMatch(/^dl_/);
    expect(result.scenarios.expiry.delivery.pending).toBe(0);
    // All temporary subscriptions, endpoints, and topics were cleaned up.
    expect(subs.size).toBe(0);
    expect(endpoints.size).toBe(0);
    expect(topics.size).toBe(0);
    expect(deleted.length).toBe(8);
  });

  it("cleans up created resources even when a scenario fails", async () => {
    const deleted: string[] = [];
    let seq = 0;
    const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const fetchImpl: typeof fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init.method ?? "GET").toUpperCase();
      const path = url.pathname;
      if (method === "PUT" && path.startsWith("/v1/topics/")) return jsonRes({ name: path.slice("/v1/topics/".length) }, 201);
      if (method === "DELETE") { deleted.push(path); return jsonRes({ deleted: true }); }
      if (method === "POST" && path === "/v1/endpoints") return jsonRes({ id: `ep_${++seq}` }, 201);
      if (method === "POST" && path === "/v1/subscriptions") return jsonRes({ id: `sub_${++seq}` }, 201);
      if (method === "POST" && path.startsWith("/@")) return jsonRes({ error: "boom" }, 500);
      return jsonRes({ error: "unhandled" }, 404);
    };

    await expect(runEscalationE2e({
      baseUrl: "https://staging.subetha.us",
      token: "se_test",
      handle: "alice",
      runId: "fail1",
      fetchImpl,
      sleep: async () => {},
    })).rejects.toThrow(/dry-run failed \(500\)/);
    expect(deleted.filter((p) => p.startsWith("/v1/subscriptions/"))).toHaveLength(2);
    expect(deleted.filter((p) => p.startsWith("/v1/endpoints/"))).toHaveLength(2);
    expect(deleted.filter((p) => p.startsWith("/v1/topics/"))).toHaveLength(4);
  });
});
