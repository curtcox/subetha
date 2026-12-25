// The console's Reports tab: make a key, take reports, read what a stranger sent as plain text.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { Reporter } from "@subetha/sdk/reports";
import { BASE, bootstrap, ownAddress, signIn } from "./helpers";

test("the owner makes a key, opens a report, marks it handled and deletes it", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const a = await bootstrap(request, 1), topic = `@${a.handle}/app-reports`;
  await signIn(page, a.token, "#tab=reports");
  await page.locator('#tabs button[data-tab="reports"]').click();
  await expect(page.locator("#repNone")).toBeVisible();

  // The relay hears of the key only once the person says the file is saved.
  await page.locator("#repNew").fill(topic);
  const download = page.waitForEvent("download");
  await page.locator("#repMake").click();
  const keyFile = await (await download).path(), keys = JSON.parse(readFileSync(keyFile, "utf8")) as { keys: JsonWebKey[] };
  const policy = async () => ((await (await request.get("/v1/topics", { headers: { Authorization: `Bearer ${a.token}` } })).json()) as { topics: { name: string; policy: { reports?: { keys: JsonWebKey[] } } }[] }).topics.find((t) => t.name === topic)?.policy;
  expect(await policy()).toBeUndefined();
  await page.locator("#repTurnOn").click();
  await expect(page.locator("#repNewMsg")).toContainText("takes reports");
  const { d, ...pub } = keys.keys[0]!;
  expect(JSON.parse(/\{.*\}/.exec((await page.locator("#repNewMsg").textContent())!)![0])).toEqual({ topic, key: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y }, days: 30 });
  expect((await policy())!.reports!.keys).toEqual([{ kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y }]);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain(d!);
  await expect(page.locator("#repMsg")).toHaveText("No reports match.");

  const reporter = new Reporter({ app: "Example <b>", version: "1.2", topic, key: pub as never, relay: BASE, fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers as Record<string, string>, ...ownAddress() } }) });
  reporter.error(new Error('<img src=x onerror="document.title=1">'));
  const { id } = await reporter.send(await reporter.build("It <i>froze</i>"));

  // A new visit has no key: the file opens the reports again.
  await page.reload();
  await page.locator('#tabs button[data-tab="reports"]').click();
  await expect(page.locator("#repMsg")).toContainText("Choose this topic's key file");
  await page.locator("#repKeyFile").setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await expect(page.locator("#repKeyMsg")).toHaveText("That isn't a report key file.");
  await page.locator("#repKeyFile").setInputFiles(keyFile);
  await expect(page.locator("#repRows tr")).toHaveCount(1);
  await expect(page.locator("#repRows")).toContainText(id);
  await expect(page.locator("#repRows")).toContainText("Example <b> 1.2");
  await page.locator("#repRows button").click();
  await expect(page.locator("#repOneText")).toContainText("It <i>froze</i>");
  await expect(page.locator('[data-panel="reports"] img, [data-panel="reports"] i')).toHaveCount(0);

  await page.getByRole("button", { name: "Mark handled" }).click();
  await expect(page.locator("#repMsg")).toHaveText("No reports match.");
  await page.locator("#repAll").check();
  await page.locator("#repFind").click();
  await page.locator("#repRows button").click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.locator("#repMsg")).toHaveText("No reports match.");
  expect(errors).toEqual([]);
});
