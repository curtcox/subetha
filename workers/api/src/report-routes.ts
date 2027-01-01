// HTTP routes for problem reports (REPORTS_PLAN.md): anyone may send one to a topic that takes
// them; the topic's owner and the readers they allow list, open and mark them.
import { isSealedReport, isTopic, MAX_REPORT_REQUEST_BYTES, REPORT_DEVICE_RE, REPORT_ID_RE } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAccount, requireTopics, scopeAllows } from "./auth.ts";
import { checkRelayCircuit } from "./cron.ts";
import { requireDbaGrant } from "./dba.ts";
import { callerFor } from "./relay-profile.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError, unwrap } from "./errors.ts";
import { principal, type App, type C } from "./http.ts";
import { resolveMe } from "./me-topic.ts";
import type { Principal } from "./types.ts";

const MAX_PAGE = 100;

/** The network a sender is counted under: an IPv4 address, or an IPv6 /56, which is what one home gets. */
export function addressBlock(ip: string | undefined): string {
  if (!ip?.includes(":")) return ip ?? "unknown";
  const [head = "", tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - end.length)).fill("0"), ...end);
  }
  const n = groups.slice(0, 4).map((g) => Number.parseInt(g, 16) || 0);
  return `${n.slice(0, 3).map((g) => g.toString(16)).join(":")}:${((n[3] ?? 0) >> 8).toString(16)}/56`;
}

function mayPublish(p: Principal, topic: string): boolean {
  if (p.kind === "token") return scopeAllows(p.scopes, "publish", topic);
  return p.kind !== "device" || !p.dba || p.dba.allows("publish", topic);
}

/** The topic named by ?topic=, for a caller whose credential covers reading it. */
async function readable(c: C, p: Principal): Promise<string> {
  requireAccount(p);
  const topic = await resolveMe(c.env, p, c.req.query("topic"));
  if (!topic || !isTopic(topic)) throw new ApiError("bad_request", "?topic= is required");
  if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
  requireDbaGrant(p, "subscribe", topic);
  return topic;
}

function reportId(c: C): string {
  const id = (c.req.param("id") ?? "").toUpperCase();
  if (!REPORT_ID_RE.test(id)) throw new ApiError("not_found", "no such report");
  return id;
}

export function registerReportRoutes(app: App) {
  app.post("/v1/reports", async (c) => {
    const p = await principal(c);
    if (Number(c.req.header("content-length") ?? 0) > MAX_REPORT_REQUEST_BYTES) throw new ApiError("message_too_large", `a report is at most ${MAX_REPORT_REQUEST_BYTES / 1024} KB`);
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > MAX_REPORT_REQUEST_BYTES) throw new ApiError("message_too_large", `a report is at most ${MAX_REPORT_REQUEST_BYTES / 1024} KB`);
    let body: Record<string, unknown> = {};
    try { body = Object(JSON.parse(new TextDecoder().decode(raw))) as Record<string, unknown>; } catch { /* refused below */ }
    const { topic, id, device, kid, sealed, pay } = body;
    if (!isTopic(topic)) throw new ApiError("invalid_topic");
    if (typeof id !== "string" || !REPORT_ID_RE.test(id)) throw new ApiError("bad_request", "id must be R- and 12 characters");
    if (typeof device !== "string" || !REPORT_DEVICE_RE.test(device)) throw new ApiError("bad_request", "device must be 32 random bytes, base64url");
    if (typeof kid !== "string" || !isSealedReport(sealed)) throw new ApiError("bad_request", "a report must be sealed to one of the topic's keys");
    const circuit = await checkRelayCircuit(c.env);
    if (circuit) throw new ApiError("provider_unavailable", `relay circuit breaker is active: ${circuit}`);
    const sent = unwrap(await topicStub(c.env, topic).sendReport({
      id, device, kid, sealed, address: addressBlock(c.req.header("cf-connecting-ip")), caller: await callerFor(c.env, p, topic), pay: pay === true && mayPublish(p, topic),
    }));
    return c.json(sent, 201);
  });

  app.get("/v1/reports", async (c) => {
    const p = await principal(c);
    const topic = await readable(c, p);
    const number = (name: string) => {
      const v = c.req.query(name);
      if (v === undefined) return null;
      if (!/^[1-9]\d{0,14}$/.test(v)) throw new ApiError("bad_request", `?${name}= must be a positive number`);
      return Number(v);
    };
    return c.json(unwrap(await topicStub(c.env, topic).listReports(await callerFor(c.env, p, topic), number("before"), Math.min(number("limit") ?? MAX_PAGE, MAX_PAGE))));
  });

  app.get("/v1/reports/:id", async (c) => {
    const p = await principal(c);
    const topic = await readable(c, p);
    return c.json(unwrap(await topicStub(c.env, topic).getReport(await callerFor(c.env, p, topic), reportId(c))));
  });

  app.post("/v1/reports/:id/handled", async (c) => {
    const p = await principal(c);
    const topic = await readable(c, p);
    const body = (await c.req.json().catch(() => ({}))) as { handled?: unknown };
    return c.json(unwrap(await topicStub(c.env, topic).markReport(await callerFor(c.env, p, topic), reportId(c), body.handled !== false)));
  });

  app.delete("/v1/reports/:id", async (c) => {
    const p = await principal(c);
    const owner = requireTopics(p);
    const topic = await readable(c, p);
    const id = reportId(c);
    const done = unwrap(await topicStub(c.env, topic).deleteReport(await callerFor(c.env, p, topic), id));
    await audit(c.env, owner, actorOf(p), "report.delete", { topic, id });
    return c.json(done);
  });
}
