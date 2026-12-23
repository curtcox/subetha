// What a topic takes problem reports with (REPORTS_PLAN.md): GET and PUT /v1/reports/settings read and
// change its `reports` setting and nothing else in its policy. PUT /v1/topics replaces the whole
// policy; here an app's owner, their agent or their device can't lose the rest of it by accident.
//
// A devicebasedauth.org device or connected client with `subetha:reports:setup` may use both
// (^diag-device-setup). Taking reports lets strangers send at the owner's expense, and the keys decide
// who can read them, so its every change is approved by the owner at DBA, bound to the exact body.
import { isTopic, REPORT_DEFAULTS } from "@subetha/sdk/protocol";
import { validatePolicy } from "./accounts.ts";
import { requireAccount, requireTopics } from "./auth.ts";
import { authorizeDbaOnline, parseRawJson, sha256Base64url } from "./dba-online.ts";
import { ApiError } from "./errors.ts";
import { principal, type App, type C } from "./http.ts";
import { resolveMe } from "./me-topic.ts";
import { dbaDevicePrincipal } from "./notify.ts";
import { checkReportsPolicy, sameReports, type ReportsPolicy } from "./report-policy.ts";
import { ownTopic, saveTopic } from "./topic-routes.ts";
import type { Principal } from "./types.ts";

async function settable(c: C, p: Principal, asked: unknown): Promise<{ topic: string; owner: string }> {
  const id = requireAccount(p), device = dbaDevicePrincipal(p);
  const topic = typeof asked === "string" ? await resolveMe(c.env, p, asked) : undefined;
  if (!topic || !isTopic(topic)) throw new ApiError("bad_request", "topic is required");
  if (!device) return { topic, owner: requireTopics(p) };
  if (!device.dba.canRequestOnline("reports:setup", topic)) {
    throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for subetha:reports:setup on ${topic}`, { required_scope: "subetha:reports:setup" });
  }
  return { topic, owner: id };
}

export function registerReportSettingsRoutes(app: App) {
  app.get("/v1/reports/settings", async (c) => {
    const { topic, owner } = await settable(c, await principal(c), c.req.query("topic"));
    const existing = await ownTopic(c, owner, topic);
    return c.json({ topic, reports: existing?.policy.reports ?? null });
  });

  app.put("/v1/reports/settings", async (c) => {
    const p = await principal(c), raw = await c.req.text();
    const body = Object(parseRawJson<unknown>(raw)) as { topic?: unknown; reports?: unknown };
    const { topic, owner } = await settable(c, p, body.topic);
    if (body.reports === undefined) throw new ApiError("bad_request", "reports is required: the setting with its keys, or null to take none");
    const reports = validatePolicy(body.reports === null ? {} : { reports: body.reports }).reports;
    const existing = await ownTopic(c, owner, topic);
    const { reports: before, ...rest } = existing?.policy ?? {};
    const answer = { topic, reports: reports ?? null };
    // Nobody is asked to approve what is already so, and a repeat after a lost answer costs nothing.
    if (sameReports(before, reports)) return c.json(answer);
    const policy = { ...rest, ...(reports ? { reports } : {}) };
    await checkReportsPolicy(topic, policy);
    const device = dbaDevicePrincipal(p);
    let cost = 0;
    if (device) {
      limitDevice(before, reports);
      cost = await authorizeDbaOnline(c, device, "reports:setup", topic, await sha256Base64url(raw));
    }
    await saveTopic(c, p, owner, topic, policy, existing);
    return c.json(answer, existing ? 200 : 201, cost ? { "x-cost-micros": String(cost) } : undefined);
  });
}

/** The approval names the topic, not the numbers, so a device can't raise what reports may cost a day. */
function limitDevice(before: ReportsPolicy | undefined, asked: ReportsPolicy | undefined): void {
  const most = Math.max(before?.daily_cap_micros ?? 0, REPORT_DEFAULTS.daily_cap_micros);
  if ((asked?.daily_cap_micros ?? 0) > most) throw new ApiError("forbidden", `a devicebasedauth.org device can't set daily_cap_micros over ${most}; raise it with the account`);
}
