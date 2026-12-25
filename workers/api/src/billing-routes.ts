// HTTP routes for billing: checkout, and the sign-in provider's account webhook.
import { closeSigninStreams, signinQueries } from "./account-signins.ts";
import { accountQueries, audit, invalidateAccount, syncAccountPaused } from "./accounts.ts";
import { deviceQueries } from "./device-queries.ts";
import { tokenQueries } from "./token-queries.ts";
import { tokensRevoked } from "./token-revoke.ts";
import { requireAdmin } from "./auth.ts";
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

    const acct = await signinQueries.billing(c.env.DB)
      .bind(evt.subject)
      .first<{ id: string; email: string | null; daily_cap_micros: number | null; monthly_cap_micros: number | null; oldest: number }>();
    if (!acct) {
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true, ignored: true });
    }

    if (evt.kind === "email_updated") {
      if (acct.oldest && evt.email !== acct.email) {
        await accountQueries.updateEmail(c.env.DB).bind(evt.email, acct.id).run();
        await invalidateAccount(c.env, acct.id);
        await audit(c.env, acct.id, provider.name, "account.email_updated", { via: `${provider.name}_webhook` });
      }
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true });
    }

    // One of several ways in: only that one goes. The account closes with its last.
    if ((await signinQueries.removeUnlessLast(c.env.DB).bind(evt.subject, acct.id, 0).run()).meta.changes) {
      await closeSigninStreams(c.env, acct.id, evt.subject);
      await audit(c.env, acct.id, provider.name, "clerk.unlink", { clerk_id: evt.subject, event: evt.rawType });
      await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
      return c.json({ received: true });
    }

    const now = Date.now();
    const { results: tokRows } = await tokenQueries.activeIdsForAccount(c.env.DB).bind(acct.id).all<{ id: string }>();
    await c.env.DB.batch([
      accountQueries.pauseAndDisableRecharge(c.env.DB).bind(acct.id),
      tokenQueries.revokeForAccount(c.env.DB).bind(now, acct.id),
      deviceQueries.revokeForAccount(c.env.DB).bind(now, acct.id),
    ]);
    await tokensRevoked(c.env, acct.id, tokRows.map((r) => r.id));
    await accountStub(c.env, acct.id).setControls({ paused: true, dailyCapMicros: acct.daily_cap_micros, monthlyCapMicros: acct.monthly_cap_micros });
    await syncAccountPaused(c.env, acct.id, true);
    await invalidateAccount(c.env, acct.id);
    await audit(c.env, acct.id, provider.name, "account.clerk_deleted", { event: evt.rawType, revoked_tokens: tokRows.length });
    await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
    return c.json({ received: true });
  });
}
