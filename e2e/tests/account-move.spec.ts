// Moving topics between two accounts of one person in the console: offered by one, accepted by the
// other, each signing in again, at devicebasedauth.org or with Google.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { clerkBrowser, clerkToken } from "./clerk-browser.ts";
import { auth, bootstrap, signIn } from "./helpers.ts";
import { accountOf, createNewAccount, device, fund, pickHandle, signInWithClerk, signInWithDba, unique } from "./people.ts";

const publish = async (request: APIRequestContext, token: string, topic: string, message: string) =>
  expect((await request.post(`/${topic}`, { headers: auth(token), data: message })).status()).toBe(200);
const openAccount = (page: Page) => page.locator('#tabs button[data-tab="audit"]').click();

test("topics and the handle move from an account with Google to one with devicebasedauth.org", async ({ browser, page, request }) => {
  // The old account: a console token, with a Google sign-in added.
  const old = await bootstrap(request, 5), google = `user_${unique("mv")}`;
  expect((await request.post("/v1/clerk/link", { headers: auth(old.token), data: { clerk_session_token: await clerkToken(request, google), name: "Google" } })).ok()).toBe(true);
  await publish(request, old.token, `@${old.handle}/door`, "ding");
  // The new one, on another device.
  const phone = await device(browser, request, { dba: `acct_${unique("mv")}` });
  await signInWithDba(phone);
  await createNewAccount(phone);
  const handle = unique("mvnew");
  await pickHandle(phone, handle);
  const { id } = await accountOf(phone, request);
  await fund(request, id, 5);

  // An old Google session doesn't do: the person signs in again.
  await clerkBrowser(page, await clerkToken(request, google, { fva: [90, -1] }));
  await page.goto("/console/");
  await expect(page.locator("#who")).toHaveText(`@${old.handle}`);
  await openAccount(page);
  await page.locator("#moveTo").fill(`@${handle}`);
  await page.locator("#moveHandle").selectOption(old.handle);
  await page.locator("#moveForm button").click();
  await expect(page.locator("#movePlanTopics")).toHaveText(`the handle @${old.handle}, @${old.handle}/door`);
  await expect(page.locator("#movePlanNotes")).toContainText("can go on publishing");
  await page.locator("#movePlanGo").click();
  await expect(page.locator("#authMsg")).toContainText("go on with the move");
  await signInWithClerk(page, request, google, { fva: [0, -1] });
  await expect(page.locator("#moveMsg")).toContainText(`Offered. Sign in as @${handle}`);

  // The new account reviews it and accepts, confirming at devicebasedauth.org.
  await openAccount(phone);
  await phone.locator("[data-move-review]").click();
  await expect(phone.locator("#movePlanTitle")).toHaveText(`@${old.handle} offers you the handle @${old.handle} and 1 topic`);
  await phone.locator("#movePlanGo").click();
  await expect(phone.locator("#moveRows")).toContainText(`the handle @${old.handle} and 1 topic moved here from @${old.handle}`);
  await expect(phone).toHaveURL(/#tab=audit$/);

  await phone.locator('#tabs button[data-tab="topics"]').click();
  await expect(phone.locator("#topicRows")).toContainText(`@${old.handle}/door`);
  await openAccount(page);
  await expect(page.locator("#moveRows")).toContainText(`1 topic moved to @${handle}`);
  await page.reload();
  await expect(page.locator("#who")).toHaveText(`${old.account_id} (was @${old.handle})`);
  await expect(page.locator("#create")).toBeHidden();
  // The old account's script goes on.
  await publish(request, old.token, `@${old.handle}/door`, "still");
  expect((await accountOf(phone, request)).id).toBe(id);
});

test("a console signed in with a token asks for Google again, and an offer can be refused", async ({ page, request }) => {
  const old = await bootstrap(request, 1), other = await bootstrap(request, 1), google = `user_${unique("mv")}`;
  await request.post("/v1/clerk/link", { headers: auth(old.token), data: { clerk_session_token: await clerkToken(request, google) } });
  await publish(request, old.token, `@${old.handle}/a`, "one");
  await publish(request, old.token, `@${old.handle}/b`, "two");
  await clerkBrowser(page, null);
  await signIn(page, old.token);
  await openAccount(page);
  await page.locator("#moveTo").fill(other.account_id);
  await page.locator("#moveAll").uncheck();
  await page.locator(`[data-move-topic="@${old.handle}/a"]`).check();
  await page.locator("#moveKeep").uncheck();
  await page.locator("#moveForm button").click();
  await expect(page.locator("#movePlanTopics")).toHaveText(`@${old.handle}/a`);
  await expect(page.locator("#movePlanNotes")).toContainText("can no longer use them");
  await page.locator("#movePlanGo").click();
  await expect.poll(() => page.evaluate(() => (window as any).testClerkSignInOpened)).toBe(true);
  // Clerk goes back to the console once the person has signed in.
  await signInWithClerk(page, request, google, { fva: [0, -1] });
  await page.reload();
  await expect(page.locator("#moveMsg")).toContainText(`Offered. Sign in as @${other.handle}`);
  await page.locator("[data-move-cancel]").click();
  await expect(page.locator("#moveRows li")).toHaveCount(0);
});

test("the money moves with the devicebasedauth.org account that pays, once there is another way in", async ({ browser, page, request }) => {
  const to = await bootstrap(request, 0), [google, other] = [`user_${unique("mv")}`, `user_${unique("mv")}`];
  await request.post("/v1/clerk/link", { headers: auth(to.token), data: { clerk_session_token: await clerkToken(request, google) } });
  const dba = `acct_${unique("mv")}`, phone = await device(browser, request, { dba });
  await signInWithDba(phone);
  await createNewAccount(phone);
  const handle = unique("mvpay");
  await pickHandle(phone, handle);
  const { id } = await accountOf(phone, request);
  await fund(request, id, 5);
  await phone.reload();

  await phone.locator('#tabs button[data-tab="billing"]').click();
  await expect(phone.locator("#transferId")).toHaveText(dba);
  await phone.locator("#transferReady").click();
  await expect(phone.locator("#transferMsg")).toContainText("Ready.");

  const plan = async () => {
    await openAccount(phone);
    await phone.locator("#moveTo").fill(`@${to.handle}`);
    await phone.locator("#moveAll").uncheck();
    await phone.locator("#moveMoney").check();
    await phone.locator("#moveForm button").click();
    await expect(phone.locator("#movePlanTopics")).toHaveText("the money");
  };
  await plan();
  await expect(phone.locator("#movePlanNotes")).toContainText("only way to sign in");
  await expect(phone.locator("#movePlanGo")).toBeDisabled();
  const session = await phone.evaluate(() => localStorage.getItem("subetha.token"));
  expect((await request.post("/v1/clerk/link", { headers: auth(session!), data: { clerk_session_token: await clerkToken(request, other) } })).ok()).toBe(true);
  await plan();
  await expect(phone.locator("#movePlanNotes")).toContainText("The account that gives them pays");
  await phone.locator("#movePlanGo").click();
  await expect(phone.locator("#moveMsg")).toContainText(`Offered. Sign in as @${to.handle}`);

  await clerkBrowser(page, await clerkToken(request, google, { fva: [0, -1] }));
  await page.goto("/console/");
  await openAccount(page);
  await page.locator("[data-move-review]").click();
  await expect(page.locator("#movePlanRows")).toContainText(dba);
  await page.locator("#movePlanGo").click();
  await expect(page.locator("#moveRows")).toContainText(`the money moved here from @${handle}`);
  // Signing in with it opens the account that has it now.
  await phone.reload();
  await signInWithDba(phone);
  await expect(phone.locator("#who")).toContainText(`@${to.handle}`);
});

test("two accounts become one, and every sign-in then opens it", async ({ browser, page, request }) => {
  const old = await bootstrap(request, 5), google = `user_${unique("mv")}`;
  await request.post("/v1/clerk/link", { headers: auth(old.token), data: { clerk_session_token: await clerkToken(request, google), name: "Google" } });
  await publish(request, old.token, `@${old.handle}/door`, "ding");
  const made = await (await request.post("/v1/tokens", { headers: auth(old.token), data: { name: "doorbell", scopes: ["publish"] } })).json();
  const phone = await device(browser, request, { dba: `acct_${unique("mv")}` });
  await signInWithDba(phone);
  await createNewAccount(phone);
  const handle = unique("mvone");
  await pickHandle(phone, handle);
  const { id } = await accountOf(phone, request);
  await fund(request, id, 5);

  await clerkBrowser(page, await clerkToken(request, google, { fva: [0, -1] }));
  await page.goto("/console/");
  await page.locator('#tabs button[data-tab="devices"]').click();
  await page.getByRole("link", { name: "Bring the two together" }).click();
  await page.locator("#moveTo").fill(`@${handle}`);
  await page.locator("#moveJoin").check();
  await expect(page.locator("#moveParts")).toBeHidden();
  await page.locator("#moveForm button").click();
  await expect(page.locator("#movePlanNotes")).toContainText("can't be undone");
  const token = page.locator("#movePlanRows tr", { hasText: "doorbell" });
  await expect(token).toContainText("Stops");
  await token.locator("input").check();
  await expect(token).toContainText("Is limited");
  await page.locator("#movePlanGo").click();
  await expect(page.locator("#moveMsg")).toContainText(`Offered. Sign in as @${handle}`);

  await openAccount(phone);
  await phone.locator("[data-move-review]").click();
  await expect(phone.locator("#movePlanTitle")).toHaveText(`@${old.handle} offers you everything`);
  await expect(phone.locator("#moveHoldings th")).toHaveText(["", `@${old.handle}`, `@${handle}`]);
  await phone.locator("#movePlanGo").click();
  await expect(phone.locator("#moveRows")).toContainText(`everything moved here from @${old.handle}`);

  await page.reload();
  await expect(page.locator("#who")).toContainText(`@${handle}`);
  await publish(request, made.token, `@${old.handle}/door`, "still");
  expect((await request.get("/v1/account", { headers: auth(old.token) })).status()).toBe(401);
});

test("Account tab lists held handles and quotes price before claiming an additional handle", async ({ page, request }) => {
  const acct = await bootstrap(request, 2);
  const extra = unique("extra");
  await signIn(page, acct.token);
  await openAccount(page);

  await expect(page.locator("#handleRows")).toContainText(`@${acct.handle} (primary)`);
  await page.locator("#claimHandleInput").fill(`@${extra}`);
  await page.locator("#handleClaimForm button[type=submit], #handleClaimForm button:not([type])").first().click();
  await expect(page.locator("#claimHandleMsg")).toContainText(`@${extra} is available for $`);
  await expect(page.locator("#claimHandleMsg")).toContainText("can't be renamed");
  await expect(page.locator("#claimHandleBtn")).toBeVisible();
  await expect(page.locator("#claimHandleBtn")).toContainText(`Claim @${extra} for $`);

  await page.locator("#claimHandleBtn").click();
  await expect(page.locator("#claimHandleMsg")).toContainText(`@${extra} is yours`);
  await expect(page.locator("#claimHandleBtn")).toBeHidden();
  await expect(page.locator("#handleRows")).toContainText(`@${extra}`);
  await expect(page.locator(`#moveHandle option[value="${extra}"]`)).toHaveCount(1);

  // Quoting the newly claimed handle reports it as already owned.
  await page.locator("#claimHandleInput").fill(extra);
  await page.locator("#handleClaimForm button:not([type])").click();
  await expect(page.locator("#claimHandleMsg")).toHaveText(`@${extra} is already yours.`);
  await expect(page.locator("#claimHandleBtn")).toBeHidden();
});
