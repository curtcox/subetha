// Every console tab opens without throwing. The other console specs test what the panels do.
import { expect, test } from "@playwright/test";
import { bootstrap, signIn } from "./helpers.ts";

test("every tab opens without an error, and the explorer sends a request", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const a = await bootstrap(request, 1);
  await signIn(page, a.token);

  const tabs = await page.locator("#tabs button").evaluateAll((bs) => bs.map((b) => (b as HTMLElement).dataset.tab!));
  expect(tabs).toHaveLength(10);
  for (const tab of tabs) {
    await page.locator(`#tabs button[data-tab="${tab}"]`).click();
    await expect(page.locator(`[data-panel="${tab}"]`).first()).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`tab=${tab}`));
  }

  await page.locator('#tabs button[data-tab="audit"]').click();
  await expect(page.locator("#auditRows tr").first()).toBeVisible();
  const download = page.waitForEvent("download");
  await page.locator("#exportBtn").click();
  expect((await download).suggestedFilename()).toBe(`subetha-export-${a.handle}.json`);

  await page.locator('#tabs button[data-tab="explorer"]').click();
  await page.locator("#exFilter").fill("GET /v1/account");
  await expect(page.locator("#exOp")).toContainText("GET /v1/account");
  await page.locator("#exSend").click();
  await expect(page.locator("#exOut")).toContainText(a.account_id);
  await expect(page.locator("#exStatus")).toContainText("200 in");
  expect(errors).toEqual([]);
});
