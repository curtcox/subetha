// Money on the billing panel: kept by tally (mock-tally.mjs), spent here (PLAN §11, tally Phase 2).
import { expect, test } from "@playwright/test";
import { auth, bootstrap, signIn } from "./helpers.ts";

test("the billing panel sends people to tally to add money", async ({ page, request }) => {
  const a = await bootstrap(request, 3);
  await signIn(page, a.token);
  await page.locator('#tabs button[data-tab="billing"]').click();
  await expect(page.locator("#tallyLink")).toHaveAttribute("href", /\?service=subetha$/);
  await expect(page.locator("#paymentsEmpty")).toBeVisible();
  // Play money from the bootstrap is in the account's subetha allowance in tally.
  const me = await (await request.get("/v1/account", { headers: auth(a.token) })).json();
  expect(me.balance_usd_micros).toBe(3_000_000);

  // Old clients' top-ups are sent to tally too.
  const r = await request.post("/v1/billing/checkout", { data: { amount_usd: 10 }, headers: auth(a.token) });
  expect(r.status()).toBe(410);
  expect((await r.json()).error).toBe("money_moved");
});
