// HTTP routes for the account: who am I, the account record, devicebasedauth.org discovery, the
// balance, ledger and usage, operator metering and circuits, and the audit log.
import { dbaLinkQueries } from "./dba-links.ts";
import { domainProof } from "./domain-proof.ts";
import { audienceSetup } from "./audience-setup.ts";
import { summaryCredentialIds } from "./summary-credentials.ts";
import { tierFor } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountQueries, accountTransportsOf, audit, createAccount, flushAccountTopicLeases, getAccount, invalidateAccount, recomputeAccountTopups12mo, syncAccountPaused, syncAccountTopics, validateHandle } from "./accounts.ts";
import { actorOf, requireAccount, requireAdmin, validateTransports } from "./auth.ts";
import { EMAIL_RE } from "./delivery/email.ts";
import { timingSafeEqual } from "./crypto.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import { topupUrl } from "./tally.ts";
import type { Env } from "./types.ts";
import { syncAccountEndpoints } from "./endpoint-model.ts";
import { INTL_COUNTRIES, parseCountries } from "./delivery/destinations.ts";
import { meterApiRequest } from "./keys.ts";
import { skuOf } from "./ledger-refs.ts";
import { leasePublishes, USAGE_LABELS } from "./usage.ts";
import { CIRCUIT_KEY, checkRelayCircuit, checkTelephonyCircuit, clearRelayCircuit, tripRelayCircuit } from "./cron.ts";
import { emitMetric } from "./telemetry.ts";
import { siteEventJwksResponse } from "./site-events.ts";
import { principal, type App } from "./http.ts";

/**
 * A frozen account that has money again (added in tally, which tells subetha nothing) delivers
 * again at once; the daily rent run bills what it owes.
 */
async function unfreezeIfFunded(env: Env, id: string, available: number): Promise<void> {
  if (available <= 0) return;
  const r = await accountQueries.clearFreezeIfSet(env.DB).bind(id).run();
  if (!r.meta.changes) return;
  await invalidateAccount(env, id);
  await syncAccountEndpoints(env, id);
  await audit(env, id, "system", "account.unfrozen", { available_micros: available });
}

export function registerAccountRoutes(app: App) {
  // The account's handle, and nothing else, for any caller that acts for the account: API tokens of
  // any scope, signed-in users, enrolled devices, and devicebasedauth.org devices holding any
  // subetha action (a static web app needs the handle to name its topics, "@<handle>/<ns>_<name>").
  // Metered as one api_request (PLAN §8 rule 0).
  app.get("/v1/whoami", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    if (p.kind === "device" && p.dba && !p.dba.holdsAny(["publish", "subscribe", "notify", "topics:setup", "routing:read", "routing:write", "tokens:write"])) {
      throw new ApiError("forbidden", "this devicebasedauth.org credential holds no subetha action");
    }
    const price = await meterApiRequest(c.env, id, p, "whoami");
    const acct = await getAccount(c.env, id);
    return c.json({ handle: acct?.handle ?? null }, 200, { "x-cost-micros": String(price), "cache-control": "no-store" });
  });

  app.get("/v1/account", async (c) => {
    const id = requireAdmin(await principal(c));
    const acct = await getAccount(c.env, id);
    if (!acct) throw new ApiError("not_found");
    const [bal, telephonyCircuit] = await Promise.all([accountStub(c.env, id).balance(), checkTelephonyCircuit(c.env, id)]);
    await unfreezeIfFunded(c.env, id, bal.available);
    const transports = accountTransportsOf(acct);
    const linked = await dbaLinkQueries.existsByAccountId(c.env.DB).bind(id).first();
    // Tiers follow the payer's top-ups in tally (T13); refreshed here and nightly.
    const { topups12mo } = await recomputeAccountTopups12mo(c.env, id).catch(() => ({ topups12mo: acct.topups_12mo_micros }));
    return c.json({ id: acct.id, handle: acct.handle, email: acct.email, tier: tierFor(PRICES, topups12mo), balance_usd_micros: bal.available, reserved_usd_micros: bal.reserved, daily_cap_micros: acct.daily_cap_micros, monthly_cap_micros: acct.monthly_cap_micros ?? null, allow_transports: transports.allow, deny_transports: transports.deny, oauth_daily_cap_micros: acct.oauth_daily_cap_micros ?? null, mcp_confirm_above_micros: acct.mcp_confirm_above_micros ?? null, telephony_countries: JSON.parse(acct.telephony_countries ?? "[]") as string[], telephony_circuit: telephonyCircuit, topup_url: topupUrl(c.env), dba_linked: !!linked, pre_tally_balance_usd_micros: await accountStub(c.env, id).preTally(), paused: !!acct.paused, created_at: acct.created_at });
  });

  app.post("/v1/account", async (c) => {
    const p = await principal(c);
    if (p.kind !== "user") throw new ApiError("unauthorized", "sign in with Clerk to create an account");
    if (p.orgId && !p.orgAdmin) throw new ApiError("forbidden", "organization admin role required");
    if (p.accountId) throw new ApiError("conflict", "account already exists");
    const body = (await c.req.json().catch(() => ({}))) as { handle?: string; email?: string };
    const handle = body.handle === undefined ? null : validateHandle(body.handle);
    if (body.email !== undefined && body.email !== null && (typeof body.email !== "string" || !EMAIL_RE.test(body.email))) {
      throw new ApiError("bad_request", "invalid email address");
    }
    const acct = await createAccount(c.env, { handle, clerkId: p.clerkId, email: body.email ?? null });
    await accountStub(c.env, acct.id).setAccountId(acct.id);
    await audit(c.env, acct.id, p.clerkId, "account.create", { handle });
    return c.json({ id: acct.id, handle: acct.handle }, 201);
  });

  app.patch("/v1/account", async (c) => {
    const id = requireAdmin(await principal(c));
    const body = (await c.req.json()) as { handle?: string; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; allow_transports?: unknown; deny_transports?: unknown; oauth_daily_cap_micros?: number | null; mcp_confirm_above_micros?: number | null; paused?: boolean; telephony_countries?: string[]; auto_recharge?: { threshold_usd: number; amount_usd: number } | null };
    const acct = await getAccount(c.env, id);
    if (body.auto_recharge !== undefined) {
      throw new ApiError("money_moved", "auto-recharge moved to tally: set an auto-allowance rule there", { topup_url: topupUrl(c.env) });
    }
    if (body.handle !== undefined) {
      if (acct?.handle) throw new ApiError("conflict", "handle can't be changed once set");
      await accountQueries.updateHandle(c.env.DB).bind(validateHandle(body.handle), id).run().catch((e) => {
        throw String(e).includes("UNIQUE") ? new ApiError("conflict", "handle taken") : e;
      });
    }
    if (body.daily_cap_micros !== undefined) {
      const v = body.daily_cap_micros;
      if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new ApiError("bad_request", "daily_cap_micros must be a non-negative integer or null");
      await accountQueries.updateDailyCap(c.env.DB).bind(v, id).run();
    }
    if (body.monthly_cap_micros !== undefined) {
      const v = body.monthly_cap_micros;
      if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new ApiError("bad_request", "monthly_cap_micros must be a non-negative integer or null");
      await accountQueries.updateMonthlyCap(c.env.DB).bind(v, id).run();
    }
    if (body.allow_transports !== undefined) {
      const list = validateTransports(body.allow_transports);
      await accountQueries.updateAllowedTransports(c.env.DB).bind(list?.length ? JSON.stringify(list) : null, id).run();
    }
    if (body.deny_transports !== undefined) {
      const list = validateTransports(body.deny_transports);
      await accountQueries.updateDeniedTransports(c.env.DB).bind(list?.length ? JSON.stringify(list) : null, id).run();
    }
    if (body.paused !== undefined) await accountQueries.updatePaused(c.env.DB).bind(body.paused ? 1 : 0, id).run();
    if (body.oauth_daily_cap_micros !== undefined) {
      const v = body.oauth_daily_cap_micros;
      if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new ApiError("bad_request", "oauth_daily_cap_micros must be a non-negative integer or null");
      await accountQueries.updateOAuthDailyCap(c.env.DB).bind(v, id).run();
    }
    if (body.mcp_confirm_above_micros !== undefined) {
      const v = body.mcp_confirm_above_micros;
      if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new ApiError("bad_request", "mcp_confirm_above_micros must be a non-negative integer or null");
      await accountQueries.updateMcpConfirmAbove(c.env.DB).bind(v, id).run();
    }
    if (body.telephony_countries !== undefined) {
      const list = parseCountries(body.telephony_countries);
      if (!list) throw new ApiError("bad_request", `telephony_countries must be an array of: ${Object.keys(INTL_COUNTRIES).join(", ")}`);
      await accountQueries.updateTelephonyCountries(c.env.DB).bind(list.length ? JSON.stringify(list) : null, id).run();
      await syncAccountEndpoints(c.env, id); // numbers in countries no longer allowed stop receiving
    }
    if (body.daily_cap_micros !== undefined || body.monthly_cap_micros !== undefined || body.paused !== undefined) {
      const row = await accountQueries.controls(c.env.DB).bind(id).first<{ paused: number; daily_cap_micros: number | null; monthly_cap_micros: number | null }>();
      await accountStub(c.env, id).setControls({ paused: !!row?.paused, dailyCapMicros: row?.daily_cap_micros ?? null, monthlyCapMicros: row?.monthly_cap_micros ?? null });
    }
    await invalidateAccount(c.env, id);
    const updated = await getAccount(c.env, id);
    if (body.paused !== undefined) await syncAccountPaused(c.env, id, !!body.paused);
    else if (body.daily_cap_micros !== undefined || body.monthly_cap_micros !== undefined) await flushAccountTopicLeases(c.env, id);
    if (body.allow_transports !== undefined || body.deny_transports !== undefined) {
      const t = accountTransportsOf(updated);
      await syncAccountTopics(c.env, id, t.allow, t.deny);
    }
    await audit(c.env, id, actorOf(await principal(c)), "account.update", body);
    return c.json(updated);
  });

  // DBA domain ownership proof (^dba-domain-proof): public on BASE_URL only, written with the operator key.
  app.get("/.well-known/devicebasedauth.json", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));

  // This site's audience, for one-click registration at devicebasedauth.org.
  app.get("/.well-known/dba-audience.json", (c) => audienceSetup(c.req.raw, c.env, c.env.BASE_URL));

  app.get("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));

  app.put("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));

  app.delete("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));

  // Public halves of subetha's own site-event keys (DBA B11 J7); empty until SITE_EVENT_KEYS is set.
  app.get("/.well-known/jwks.json", (c) => siteEventJwksResponse(c.env));

  app.get("/.well-known/dba-site.json", (c) => c.json({"name": "subetha.us", "namespace": "subetha", "origin": "https://subetha.us", "summary_url": "https://subetha.us/v1/dba/summary", "openapi_url": "https://subetha.us/openapi.json", "llms_url": "https://subetha.us/llms.txt", "mcp_url": "https://subetha.us/mcp", "link_url": "https://subetha.us/console/#tab=devices", "link_status_url": "https://subetha.us/v1/dba/link-status", "signin_url": "https://subetha.us/console/#signin=dba", "deposit_url": "https://subetha.us/console/#tab=billing", "events_jwks_url": "https://subetha.us/.well-known/jwks.json", "service_tokens": ["joined-view", "events", "link-check"], "credential_spend_version": 1, "credential_spend_covers_recurring": true}));

  app.get("/v1/dba/summary", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    if (p.kind === "device") {
      if (!p.dba?.allows("account:read")) throw new ApiError("forbidden", "account:read is required");
    } else requireAdmin(p);
    const acct = await getAccount(c.env, id);
    if (!acct) throw new ApiError("not_found");
    const cost = await meterApiRequest(c.env, id, p, "summary", "account_summary");
    const summary = await accountStub(c.env, id).summary(summaryCredentialIds(c.req.query("credentials")));
    const flags = await accountQueries.frozenSince(c.env.DB).bind(id).first<{ frozen_since: number | null }>();
    await audit(c.env, id, p.kind === "device" && p.dba?.service ? "devicebasedauth.org joined view" : actorOf(p), "account.read", {});
    c.header("X-Cost-Microdollars", String(cost)); c.header("x-cost-micros", String(cost)); c.header("X-Balance-Microdollars", String(summary.available));
    return c.json({ credential_spend_version: 1, credential_spend_month: summary.month, spent_month_by_credential: summary.credentials, site: "subetha.us", account: id, handle: acct.handle, status: flags?.frozen_since ? "frozen" : acct.paused ? "paused" : "active",
      balance_microdollars: summary.available, held_microdollars: summary.reserved, spent_today_microdollars: summary.spentToday, spent_month_microdollars: summary.spentMonth,
      caps: { daily_microdollars: acct.daily_cap_micros, monthly_microdollars: acct.monthly_cap_micros ?? null }, tier: tierFor(PRICES, acct.topups_12mo_micros), refundable: false,
      links: { dashboard: "https://subetha.us/console/", deposit: "https://subetha.us/console/#tab=billing" }, as_of: new Date().toISOString(), cost_microdollars: cost });
  });

  app.get("/v1/balance", async (c) => {
    const id = requireAdmin(await principal(c));
    const b = await accountStub(c.env, id).balance();
    await unfreezeIfFunded(c.env, id, b.available);
    return c.json({ available_usd_micros: b.available, reserved_usd_micros: b.reserved });
  });

  app.get("/v1/ledger", async (c) => {
    const id = requireAdmin(await principal(c));
    // `cursor` (opaque, J8 conventions) and the older `after` sequence are the same position.
    const afterRaw = Number(c.req.query("cursor") ?? c.req.query("after") ?? 0);
    const after = Number.isFinite(afterRaw) && afterRaw >= 0 ? Math.floor(afterRaw) : 0;
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100, 1), 1000);
    const entries = await accountStub(c.env, id).entries(after, limit);
    return c.json({ entries, next_cursor: entries.length === limit ? String(entries[entries.length - 1]!.seq) : null });
  });

  app.get("/v1/usage", async (c) => {
    const id = requireAdmin(await principal(c));
    const days = Math.min(Math.max(Math.floor(Number(c.req.query("days") ?? 30)) || 30, 1), 90);
    return c.json({ categories: USAGE_LABELS, ...(await accountStub(c.env, id).usage(days)) });
  });

  /** Operator metering export for provider invoice reconciliation (PRINCIPLES.md §4.1.7). */
  app.get("/v1/operator/metering", async (c) => {
    const want = c.env.CHAT_OPERATOR_TOKEN;
    const got = c.req.header("x-operator-token") ?? "";
    if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator metering requires the operator token");
    const parseTs = (raw: string | undefined, fallback: number, name: string): number => {
      if (!raw) return fallback;
      const num = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(num)) throw new ApiError("bad_request", `${name} must be an ISO timestamp or epoch ms`);
      return Math.floor(num);
    };
    const now = Date.now();
    const to = parseTs(c.req.query("to"), now, "to");
    const from = parseTs(c.req.query("from"), to - 30 * 86_400_000, "from");
    if (from >= to) throw new ApiError("bad_request", "from must be earlier than to");
    if (to - from > 400 * 86_400_000) throw new ApiError("bad_request", "range cannot exceed 400 days");

    const { results } = await c.env.DB.prepare(
      `SELECT j.kind, j.amount, j.ref,
              CASE WHEN j.kind IN ('settle', 'release') THEN COALESCE(
                (SELECT r.meta FROM ledger_journal r WHERE r.account_id = j.account_id AND r.ref = j.ref
                   AND r.kind = 'reserve' AND r.seq < j.seq ORDER BY r.seq DESC LIMIT 1),
                j.meta
              ) ELSE j.meta END AS sku_meta
         FROM ledger_journal j
        WHERE j.time >= ? AND j.time < ? AND j.kind IN ('charge', 'reserve', 'settle', 'release', 'lease', 'lease_return')`,
    ).bind(from, to).all<{ kind: string; amount: number; ref: string; sku_meta: string | null }>();

    const skus: Record<string, { events: number; revenue_micros: number }> = {};
    let totalRevenueMicros = 0;
    for (const row of results) {
      if (row.kind === "lease" || row.kind === "lease_return") {
        // A topic's lease: live delivery and retention, plus the owner's own publishes it paid for.
        const pub = row.kind === "lease_return" ? leasePublishes(row.sku_meta) : { micros: 0, count: 0 };
        const live = (skus["deliver_live"] ??= { events: 0, revenue_micros: 0 });
        live.revenue_micros += -row.amount - pub.micros;
        if (pub.count) {
          const p = (skus["publish"] ??= { events: 0, revenue_micros: 0 });
          p.events += pub.count;
          p.revenue_micros += pub.micros;
        }
        totalRevenueMicros += -row.amount;
        continue;
      }
      const sku = skuOf(row.ref, row.sku_meta) ?? "unattributed";
      const entry = (skus[sku] ??= { events: 0, revenue_micros: 0 });
      if (row.kind === "reserve" || row.kind === "charge") entry.events++;
      else if (row.kind === "release") entry.events = Math.max(0, entry.events - 1);
      entry.revenue_micros += -row.amount;
      totalRevenueMicros += -row.amount;
    }
    for (const entry of Object.values(skus)) entry.revenue_micros = Math.max(0, entry.revenue_micros);
    totalRevenueMicros = Math.max(0, totalRevenueMicros);

    return c.json({
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      total_revenue_micros: totalRevenueMicros,
      total_revenue_usd: Math.round(totalRevenueMicros) / 1e6,
      skus,
    });
  });

  /** Operator circuit breaker inspection and manual trip/clear (PRINCIPLES.md §4.3.1). */
  app.get("/v1/operator/circuits", async (c) => {
    const want = c.env.CHAT_OPERATOR_TOKEN;
    const got = c.req.header("x-operator-token") ?? "";
    if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator circuits require the operator token");
    const [telephony, relay] = await Promise.all([c.env.CACHE.get(CIRCUIT_KEY), checkRelayCircuit(c.env)]);
    return c.json({ telephony: telephony ?? null, relay: relay ?? null });
  });

  app.put("/v1/operator/circuits", async (c) => {
    const want = c.env.CHAT_OPERATOR_TOKEN;
    const got = c.req.header("x-operator-token") ?? "";
    if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator circuits require the operator token");
    const body = await c.req.json<{ circuit?: string; open?: boolean; reason?: string; ttl_s?: number }>().catch(() => null);
    if (!body || (body.circuit !== "relay" && body.circuit !== "telephony") || typeof body.open !== "boolean") {
      throw new ApiError("bad_request", 'body must be { "circuit": "relay" | "telephony", "open": boolean, "reason"?: string, "ttl_s"?: number }');
    }
    const ttlS = body.ttl_s !== undefined ? Math.min(Math.max(Math.floor(Number(body.ttl_s)), 60), 30 * 86_400) : 2 * 86_400;
    if (!Number.isFinite(ttlS)) throw new ApiError("bad_request", "ttl_s must be a positive number");
    const reason = (body.reason ?? "operator manual trip").trim().slice(0, 240) || "operator manual trip";
    if (body.circuit === "relay") {
      if (body.open) await tripRelayCircuit(c.env, reason, ttlS);
      else await clearRelayCircuit(c.env);
    } else {
      if (body.open) {
        await c.env.CACHE.put(CIRCUIT_KEY, `open: ${reason}`, { expirationTtl: ttlS });
        emitMetric(c.env, { accountId: "system", event: "circuit", transport: "sms", outcome: "tripped", detail: reason });
      } else {
        await c.env.CACHE.delete(CIRCUIT_KEY);
      }
    }
    const [telephony, relay] = await Promise.all([c.env.CACHE.get(CIRCUIT_KEY), checkRelayCircuit(c.env)]);
    return c.json({ telephony: telephony ?? null, relay: relay ?? null });
  });

  app.get("/v1/audit", async (c) => {
    const id = requireAdmin(await principal(c));
    const before = Number(c.req.query("before") ?? 0) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const { results } = await c.env.DB.prepare("SELECT id, actor, action, detail, time FROM audit_log WHERE account_id = ? AND id < ? ORDER BY id DESC LIMIT ?")
      .bind(id, before, limit).all<{ id: number; actor: string; action: string; detail: string | null; time: number }>();
    const entries = results.map((r) => {
      let detail: unknown = r.detail;
      try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { /* stored as text */ }
      return { ...r, detail };
    });
    return c.json({ entries, next_before: entries.length === limit ? entries[entries.length - 1]!.id : null });
  });
}
