// "Report a problem" in SubEtha's own pages, with nobody signed in (sdk/js/src/reports/own-page.ts).
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { generateSealingKey, openSealed } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap, CHAT, signIn } from "./helpers";

/** An operator who takes reports, and a relay whose configuration says so (PROBLEM_REPORTS). */
async function operator(page: Page, request: APIRequestContext) {
  const o = await bootstrap(request, 1), keys = await generateSealingKey(), topic = `@${o.handle}/reports`;
  const made = await request.put(`/v1/topics/${encodeURIComponent(topic)}`, { headers: auth(o.token), data: { policy: { reports: { keys: [keys.publicJwk] } } } });
  expect(made.status()).toBe(201);
  await configure(page, { topic, key: keys.publicJwk, days: 30 });
  const read = async (id: string) => openSealed(keys.privateJwk, ((await (await request.get(`/v1/reports/${id}?topic=${encodeURIComponent(topic)}`, { headers: auth(o.token) })).json()) as { sealed: string }).sealed);
  return { read };
}
const configure = (page: Page, reports: object | null) => page.route("**/v1/config", async (route) => {
  const r = await route.fetch();
  await route.fulfill({ response: r, json: { ...(await r.json()), reports } });
});

/** Sends the open dialog's report and returns what its owner reads. */
async function sendAndRead(page: Page, to: Awaited<ReturnType<typeof operator>>, note: string) {
  const dialog = page.getByRole("dialog", { name: "Report a problem" });
  await expect(dialog).toContainText(`Only the people who run ${new URL(BASE).host} can read a report`);
  await dialog.getByLabel("What went wrong?").fill(note);
  const shown = (await dialog.locator("pre").textContent())!;
  await dialog.getByRole("button", { name: "Send report" }).click();
  const id = /R-[0-9A-Z]{12}/.exec((await page.getByRole("dialog").getByRole("status").filter({ hasText: "report number" }).textContent())!)![0];
  const read = await to.read(id);
  expect(read).toBe(shown);
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  return JSON.parse(read) as { app: string; page: string; version: string; steps: { what: string; detail?: object }[]; requests: object[]; errors: object[] };
}

test("a refused console sign-in offers a report, signed out", async ({ page, request }) => {
  const to = await operator(page, request);
  await page.goto("/console/");
  await expect(page.locator("#reportBtn")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("subetha.dbaSigninState", "planted-state"));
  await page.goto("/console/?x=1#dba-signin=1&state=planted-state&code=planted-code");
  await page.getByRole("button", { name: "Report it…" }).click();
  const r = await sendAndRead(page, to, "can't sign in");
  expect(r).toMatchObject({ app: "SubEtha console", page: "/console/signin", steps: [{ what: "came back from devicebasedauth.org", detail: { approved: true, this_tab: true } }] });
  expect(r.requests).toContainEqual(expect.objectContaining({ method: "POST", path: "/v1/dba/signin/finish" }));
  expect(JSON.stringify(r)).not.toMatch(/planted/);
});

test("the console's button works signed in, and names no account or topic", async ({ page, request }) => {
  const to = await operator(page, request), a = await bootstrap(request, 1);
  await signIn(page, a.token);
  await page.locator('#tabs button[data-tab="topics"]').click();
  await page.locator("#topicName").fill(`@${a.handle}/planted-topic`);
  await page.locator("#topicSave").click();
  await expect(page.locator("#topicMsg")).toHaveText("Saved.");
  await page.locator("#reportBtn").click();
  const r = await sendAndRead(page, to, "");
  expect(r).toMatchObject({ page: "/console/topics" });
  expect(r.steps).toContainEqual(expect.objectContaining({ what: "opened a tab", detail: { tab: "topics" } }));
  for (const secret of [a.handle, a.token, a.account_id, "planted"]) expect(JSON.stringify(r)).not.toContain(secret);
});

test("chat reports from its sign-in page and from an invite link, without the invite code", async ({ page, request }) => {
  const to = await operator(page, request);
  await page.goto(`${CHAT}/chat/`);
  await page.getByRole("button", { name: "Report a problem" }).click();
  expect(await sendAndRead(page, to, "no way in")).toMatchObject({ app: "SubEtha Chat", page: "/chat/signin" });
  await page.goto("/join/@planted-workspace/inv_plantedcodeabcdef");
  await page.getByRole("button", { name: "Report a problem" }).click();
  const r = await sendAndRead(page, to, "dead link");
  expect(r).toMatchObject({ page: "/chat/join" });
  expect(JSON.stringify(r)).not.toContain("planted");
});

test("a relay that names no topic shows no button", async ({ page }) => {
  await configure(page, null);
  for (const path of ["/console/", "/chat/", `${CHAT}/chat/`]) {
    const config = page.waitForResponse("**/v1/config");
    await page.goto(path);
    await config;
    await expect(page.getByText("API token").first()).toBeAttached();
    await expect(page.getByRole("button", { name: "Report a problem" })).toHaveCount(0);
  }
});
