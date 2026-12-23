// "Report a problem" (sdk/js/src/reports) in an app on another origin, with a strict CSP and nobody
// signed in, against the real relay.
import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { generateSealingKey, openSealed } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap } from "./helpers";

const APP = "https://app.test";
const CSP = `default-src 'none'; script-src ${APP}; connect-src ${BASE}; require-trusted-types-for 'script'`;
const bundle = readFileSync(new URL("../../sdk/js/dist/reports.js", import.meta.url), "utf8");

async function setup(request: APIRequestContext, page: Page, topicOverride?: null) {
  const owner = await bootstrap(request, 1), keys = await generateSealingKey(), topic = `@${owner.handle}/reports`;
  const made = await request.put(`/v1/topics/${encodeURIComponent(topic)}`, { headers: auth(owner.token), data: { policy: { reports: { keys: [keys.publicJwk], per_hour: 1 } } } });
  expect(made.status()).toBe(201);
  const calls: string[] = [], violations: string[] = [];
  const options = { app: "Example", version: "1.0.0", topic: topicOverride === undefined ? topic : topicOverride, key: keys.publicJwk, relay: BASE };
  await page.route(`${APP}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/reports.js") return route.fulfill({ contentType: "text/javascript", body: bundle });
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: `import { Reporter, openReportDialog, watchErrors } from "/reports.js";
      const r = new Reporter(${JSON.stringify(options)}); watchErrors(r);
      r.step("opened the page"); const b = document.querySelector("#report");
      if (r.enabled) { b.hidden = false; b.onclick = () => openReportDialog(r); }
      document.querySelector("#break").onclick = () => { throw new Error("broke with token se_live_plantedsecret1"); };` });
    return route.fulfill({ contentType: "text/html", headers: { "content-security-policy": CSP }, body: `<!doctype html><title>App</title><button id="report" hidden>Report a problem</button><button id="break">Break</button><script type="module" src="/app.js"></script>` });
  });
  page.on("request", (r) => { if (!r.url().startsWith(APP)) calls.push(r.url()); });
  page.on("console", (m) => { if (/Content Security Policy|TrustedHTML/i.test(m.text())) violations.push(m.text()); });
  await page.goto(`${APP}/view?invite=plantedquery#plantedfragment`);
  const list = async () => (await (await request.get(`/v1/reports?topic=${encodeURIComponent(topic)}`, { headers: auth(owner.token) })).json()) as { reports: { id: string }[] };
  const open = async (id: string) => openSealed(keys.privateJwk, ((await (await request.get(`/v1/reports/${id}?topic=${encodeURIComponent(topic)}`, { headers: auth(owner.token) })).json()) as { sealed: string }).sealed);
  return { calls, violations, list, open };
}

// The relay is on localhost here, which Chromium keeps public sites from calling unless allowed.
test.use({ permissions: ["local-network-access"] });

test("an error is offered, previewed, sent as shown, and opened only by the owner", async ({ page, request }) => {
  const { calls, violations, list, open } = await setup(request, page);
  await page.click("#break");
  await page.getByRole("button", { name: "Report it…" }).click();
  const dialog = page.getByRole("dialog", { name: "Report a problem" });
  await expect(dialog).toContainText("Nothing has been sent yet");
  await dialog.getByLabel("What went wrong?").fill("I pressed Break. My mail is planted@example.com");
  const shown = (await dialog.locator("pre").textContent())!;
  for (const secret of ["plantedsecret1", "plantedquery", "plantedfragment", "planted@example.com"]) expect(shown).not.toContain(secret);
  expect(JSON.parse(shown)).toMatchObject({ page: "/view", note: "I pressed Break. My mail is [removed]", steps: [{ what: "opened the page" }], errors: [{ message: expect.stringContaining("broke with") }] });
  expect(calls).toEqual([]);
  expect((await list()).reports).toEqual([]);

  await dialog.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByRole("dialog", { name: "Report sent" })).toContainText(JSON.parse(shown).id);
  expect(calls).toEqual([`${BASE}/v1/reports`]);
  expect(await open((await list()).reports[0]!.id)).toBe(shown);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("[data-subetha-report]")).toHaveCount(0);
  expect(violations).toEqual([]);
});

test("a refused or unreachable report can be saved, and declining the offer lasts", async ({ page, request }) => {
  const { list } = await setup(request, page);
  const send = async () => { await page.getByRole("button", { name: "Report a problem" }).click(); await page.getByRole("button", { name: "Send report" }).click(); };
  await page.route(`${BASE}/v1/reports`, (r) => r.abort());
  await send();
  await expect(page.getByRole("status")).toContainText("copy or save it");
  await page.unroute(`${BASE}/v1/reports`);
  await page.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByRole("dialog", { name: "Report sent" })).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  await send();
  await expect(page.getByRole("status")).toContainText("Too many reports for now. Try again in");
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save as a file" }).click()]);
  expect(file.suggestedFilename()).toMatch(/^problem-report-R-.{12}\.json$/);
  await page.keyboard.press("Escape");
  expect((await list()).reports).toHaveLength(1);

  await page.click("#break");
  await page.getByRole("button", { name: "Not now" }).click();
  await page.click("#break");
  await expect(page.getByRole("button", { name: "Report it…" })).toHaveCount(0);
});

test("an app with no topic shows no button and never offers", async ({ page, request }) => {
  const { calls } = await setup(request, page, null);
  await page.click("#break");
  await expect(page.locator("#report")).toBeHidden();
  await expect(page.locator("[data-subetha-report]")).toHaveCount(0);
  expect(calls).toEqual([]);
});

test("the dialog fits a phone, and gives focus back", async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await setup(request, page);
  await page.getByRole("button", { name: "Report a problem" }).click();
  const box = (await page.getByRole("dialog").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await expect(page.getByLabel("What went wrong?")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Report a problem" })).toBeFocused();
});
