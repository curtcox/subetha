// HTTP routes for billing: checkout, and the sign-in provider's account webhook.
import { accountQueries, audit, invalidateAccount, syncAccountPaused } from "./accounts.ts";
import { invalidateToken, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import { getSignInProvider } from "./signin-provider.ts";
import { topupUrl } from "./tally.ts";
import { principal, type App } from "./http.ts";

export function registerBillingRoutes(app: App) {
  // Money moved to tally (tally.devicebasedauth.org): the linked devicebasedauth.org identity adds
  // money there and moves it into its subetha allowance. Old clients get the way there.
  app.post("/v1/billing/checkout", async (c) => {
    requireAdmin(await principal(c));
    throw new ApiError("money_moved", undefined, { topup_url: topupUrl(c.env) });
  });

  app.post("/v1/hooks/clerk", async (c) => {
    const provider = getSignInProvider(c.env);
    const evt = await provider.parseWebhook(c.req.raw, c.env);
    const dedupeKey = `${provider.name}_evt:${evt.eventId}`;
    if (await c.env.CACHE.get(dedupeKey)) return c.json({ received: true, duplicate: true });

    if (evt.kind === "ignored") {
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true, ignored: true });
    }

    const acct = await accountQueries.billingByClerkId(c.env.DB)
      .bind(evt.subject)
      .first<{ id: string; email: string | null; daily_cap_micros: number | null; monthly_cap_micros: number | null }>();
    if (!acct) {
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true, ignored: true });
    }

    if (evt.kind === "email_updated") {
      if (evt.email !== acct.email) {
        await accountQueries.updateEmail(c.env.DB).bind(evt.email, acct.id).run();
        await invalidateAccount(c.env, acct.id);
        await audit(c.env, acct.id, provider.name, "account.email_updated", { via: `${provider.name}_webhook` });
      }
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true });
    }

    const now = Date.now();
    const { results: tokRows } = await c.env.DB.prepare("SELECT id FROM tokens WHERE account_id = ? AND revoked_at IS NULL").bind(acct.id).all<{ id: string }>();
    await c.env.DB.batch([
      accountQueries.pauseAndDisableRecharge(c.env.DB).bind(acct.id),
      c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, acct.id),
      c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, acct.id),
    ]);
    for (const r of tokRows) await invalidateToken(c.env, r.id);
    await accountStub(c.env, acct.id).setControls({ paused: true, dailyCapMicros: acct.daily_cap_micros, monthlyCapMicros: acct.monthly_cap_micros });
    await syncAccountPaused(c.env, acct.id, true);
    await invalidateAccount(c.env, acct.id);
    await audit(c.env, acct.id, provider.name, "account.clerk_deleted", { event: evt.rawType, revoked_tokens: tokRows.length });
    await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
    return c.json({ received: true });
  });
}
