// One person on several devices: each new device reaches the account they have, by
// devicebasedauth.org alone, or with Google or GitHub; and one that doesn't makes nothing.
import { devices, expect, test, type Page } from "@playwright/test";
import { accountOf, createNewAccount, device, linkAtDba, pickHandle, signInWithClerk, signInWithDba, unique } from "./people.ts";

const { defaultBrowserType: _, ...PHONE } = devices["iPhone 13"];

for (const [name, options] of [["computer", {}], ["phone", PHONE]] as const) {
  test(`a second ${name} opens the same account with devicebasedauth.org alone`, async ({ browser, request }) => {
    const dba = `acct_${unique("alone")}`;
    const handle = unique("alone");
    const first = await device(browser, request, { dba });
    await signInWithDba(first);
    await expect(first.locator("#choiceWho")).toContainText(dba);
    await createNewAccount(first);
    await pickHandle(first, handle);
    await first.locator('#tabs button[data-tab="topics"]').click();
    const token = await first.evaluate(() => localStorage.getItem("subetha.token"));
    expect((await request.put(`/v1/topics/@${handle}/alerts`, { headers: { Authorization: `Bearer ${token}` }, data: {} })).ok()).toBe(true);

    const second = await device(browser, request, { dba }, options);
    await signInWithDba(second);
    await expect(second.locator("#who")).toHaveText(`@${handle}`);
    await expect(second.locator("#choice")).toBeHidden();
    await expect(second.locator("#create")).toBeHidden();
    expect(await accountOf(second, request)).toEqual(await accountOf(first, request));
    await second.locator('#tabs button[data-tab="topics"]').click();
    await expect(second.locator('[data-panel="topics"]')).toContainText(`@${handle}/alerts`);

    // Adding it changed nothing for the first.
    await first.reload();
    await expect(first.locator("#who")).toHaveText(`@${handle}`);
  });
}

for (const provider of ["google", "github"] as const) {
  test(`a device signed in to devicebasedauth.org with ${provider} opens the account it is linked to`, async ({ browser, request }) => {
    const dba = `acct_${unique(provider)}`;
    const handle = unique(provider);
    const laptop = await device(browser, request, { dba });
    await signInWithDba(laptop);
    await createNewAccount(laptop);
    await pickHandle(laptop, handle);

    const identity = `${provider}:${handle}`;
    await linkAtDba(request, identity, dba);
    const phone = await device(browser, request, { dba: identity }, PHONE);
    await signInWithDba(phone);
    await expect(phone.locator("#who")).toHaveText(`@${handle}`);
    expect((await accountOf(phone, request)).id).toBe((await accountOf(laptop, request)).id);
  });

  test(`a ${provider} sign-in in another devicebasedauth.org account asks, makes nothing, and gets there after switching`, async ({ browser, request }) => {
    const dba = `acct_${unique(provider)}`;
    const handle = unique(provider);
    const laptop = await device(browser, request, { dba });
    await signInWithDba(laptop);
    await createNewAccount(laptop);
    await pickHandle(laptop, handle);

    const identity = `${provider}:${handle}`;
    const phone = await device(browser, request, { dba: identity }, PHONE);
    await signInWithDba(phone);
    await expect(phone.locator("#choiceWho")).toContainText("devicebasedauth.org account acct_e2e");
    await expect(phone.locator("#app")).toBeHidden();
    await phone.locator("#choiceExisting").click();
    await expect(phone.locator("#existing")).toContainText("shows the same handle");
    expect(await phone.evaluate(() => localStorage.getItem("subetha.token"))).toBeNull();

    // They bring the sign-in into their account at devicebasedauth.org, and come back.
    await linkAtDba(request, identity, dba);
    await phone.locator("#existingRetry").click();
    await expect(phone.locator("#signin")).toBeVisible();
    await signInWithDba(phone);
    await expect(phone.locator("#who")).toHaveText(`@${handle}`);
  });

  test(`the console's own ${provider} sign-in opens the account it was linked to on another device`, async ({ browser, request }) => {
    const user = `user_${unique(provider)}`;
    const handle = unique(provider);
    const laptop = await device(browser, request, { dba: `acct_${unique(provider)}`, clerk: user });
    await signInWithDba(laptop);
    await createNewAccount(laptop);
    await pickHandle(laptop, handle);

    // Before it is linked, a new device asks and makes nothing.
    const early = await device(browser, request, { clerk: user }, PHONE);
    await signInWithClerk(early, request, user);
    await expect(early.locator("#choiceWho")).toContainText("Google or GitHub sign-in");
    await early.locator("#choiceExisting").click();
    await expect(early.locator("#existing")).toContainText("link it under Devices");

    await laptop.locator('#tabs button[data-tab="devices"]').click();
    await signInWithClerk(laptop, request, user);
    await laptop.locator("#clerkLinkBtn").click();
    await expect(laptop.locator("#clerkSignins li")).toContainText(`(${user}@example.com)`);

    const phone = await device(browser, request, { clerk: user }, PHONE);
    await signInWithClerk(phone, request, user);
    await expect(phone.locator("#who")).toHaveText(`@${handle}`);
    expect((await accountOf(phone, request)).id).toBe((await accountOf(laptop, request)).id);
  });

  test(`linking a ${provider} sign-in that opens another account says which one`, async ({ browser, request }) => {
    const user = `user_${unique(provider)}`;
    const other = unique("other");
    const phone = await device(browser, request, { clerk: user }, PHONE);
    await signInWithClerk(phone, request, user);
    await createNewAccount(phone);
    await pickHandle(phone, other);

    const laptop = await device(browser, request, { dba: `acct_${unique(provider)}`, clerk: user });
    await signInWithDba(laptop);
    await createNewAccount(laptop);
    const handle = unique(provider);
    await pickHandle(laptop, handle);
    await laptop.locator('#tabs button[data-tab="devices"]').click();
    await signInWithClerk(laptop, request, user);
    await laptop.locator("#clerkLinkBtn").click();
    await expect(laptop.locator("#clerkLinkMsg")).toContainText(`@${other}`);
    await expect(phone.locator("#who")).toHaveText(`@${other}`);
    await expect(laptop.locator("#who")).toHaveText(`@${handle}`);
  });
}

test("Google on one device and GitHub on another reach one account, until one is removed", async ({ browser, request }) => {
  const handle = unique("both"), google = `user_${unique("google")}`, github = `user_${unique("github")}`;
  const laptop = await device(browser, request, { dba: `acct_${unique("both")}`, clerk: google });
  await signInWithDba(laptop);
  await createNewAccount(laptop);
  await pickHandle(laptop, handle);
  await laptop.locator('#tabs button[data-tab="devices"]').click();
  await signInWithClerk(laptop, request, google);
  await laptop.locator("#clerkLinkBtn").click();
  const listed = laptop.locator("#clerkSignins li");
  await expect(listed).toContainText(`Google (${google}@example.com)`);

  // The next one: the first makes way in this browser, and stays on the account.
  await laptop.locator("#clerkLinkBtn").click();
  await laptop.waitForFunction(() => (window as any).testClerkSignInOpened === true);
  await signInWithClerk(laptop, request, github);
  await expect(laptop.locator("#clerkLinkStatus")).toContainText(`GitHub (${github}@example.com), which isn't added yet`);
  await laptop.locator("#clerkLinkBtn").click();
  await expect(listed).toHaveCount(2);

  const phone = await device(browser, request, { clerk: google }, PHONE), tablet = await device(browser, request, { clerk: github });
  await signInWithClerk(phone, request, google);
  await signInWithClerk(tablet, request, github);
  for (const d of [phone, tablet]) await expect(d.locator("#who")).toHaveText(`@${handle}`);

  laptop.once("dialog", (d) => void d.accept());
  await laptop.locator(`[data-signin="${github}"]`).click();
  await expect(listed).toHaveCount(1);
  await tablet.reload();
  await expect(tablet.locator("#choiceWho")).toContainText("Google or GitHub sign-in");
  await phone.reload();
  await expect(phone.locator("#who")).toHaveText(`@${handle}`);
  await phone.locator('#tabs button[data-tab="devices"]').click();
  await expect(phone.locator("#clerkSignins")).toContainText("signed in with it now");

  // With devicebasedauth.org unlinked too, Google is the last way in, and stays.
  laptop.once("dialog", (d) => void d.accept());
  await laptop.locator("#dbaUnlink").click();
  await expect(laptop.locator("#dbaMsg")).toHaveText("Unlinked.");
  laptop.once("dialog", (d) => void d.accept());
  await laptop.locator(`[data-signin="${google}"]`).click();
  await expect(laptop.locator("#clerkLinkMsg")).toContainText("last way to sign in");
});

test("an iPhone tab says how to get notifications, and its Home Screen app offers them", async ({ browser, request }) => {
  const dba = `acct_${unique("push")}`;
  for (const homeScreen of [false, true]) {
    const phone = await device(browser, request, { dba }, PHONE);
    // iOS has Web Push only in apps opened from the Home Screen; Chromium under test has it everywhere, WebKit nowhere.
    await phone.addInitScript((standalone) => {
      Object.defineProperty(navigator, "standalone", { value: standalone });
      if (standalone) Object.assign(window, { PushManager: class {}, Notification: { permission: "default" } });
      else { delete (window as any).PushManager; delete (window as any).Notification; }
    }, homeScreen);
    await phone.reload();
    await signInWithDba(phone);
    if (!homeScreen) { await createNewAccount(phone); await pickHandle(phone, unique("push")); }
    await expect(phone.locator("#who")).toContainText("@push-");
    if (homeScreen) {
      await expect(phone.locator("#pushBtn")).toBeVisible();
      await expect(phone.locator("#pushMsg")).toBeEmpty();
    } else {
      await expect(phone.locator("#pushMsg")).toContainText("Add to Home Screen");
      await expect(phone.locator("#pushBtn")).toBeHidden();
    }
  }
});

test("someone in an account without a handle can leave it for the one they have", async ({ browser, request }) => {
  const dba = `acct_${unique("mine")}`;
  const handle = unique("mine");
  const laptop = await device(browser, request, { dba });
  await signInWithDba(laptop);
  await createNewAccount(laptop);
  await pickHandle(laptop, handle);

  const phone = await device(browser, request, { dba: `acct_${unique("stray")}` }, PHONE);
  await signInWithDba(phone);
  await createNewAccount(phone);
  await phone.locator("#createExisting").click();
  await expect(phone.locator("#existingWho")).toContainText("can be left alone");
  await phone.locator("#existingBack").click();
  await expect(phone.locator("#create")).toBeVisible();
  await phone.locator("#createExisting").click();
  await phone.locator("#existingRetry").click();
  await expect(phone.locator("#signin")).toBeVisible();

  await phone.context().addCookies([{ name: "e2e_dba", value: dba, domain: "localhost", path: "/" }]);
  await signInWithDba(phone);
  await expect(phone.locator("#who")).toHaveText(`@${handle}`);
});

test("a phone reaches the account on another device in one press, from no account and from a stray one", async ({ browser, request }) => {
  const dba = `acct_${unique("pair")}`;
  const handle = unique("pair");
  const laptop = await device(browser, request, { dba });
  await signInWithDba(laptop);
  await createNewAccount(laptop);
  await pickHandle(laptop, handle);
  // The laptop says how, and opens the code at devicebasedauth.org.
  await laptop.locator('#tabs button[data-tab="devices"]').click();
  await expect(laptop.locator("#addDevice")).toBeVisible();
  await expect(laptop.locator("#addDevice")).toHaveAttribute("href", "https://devicebasedauth.org/pair.html");

  /** The other device approves whatever asks at devicebasedauth.org from here on. */
  const approves = (page: Page) => page.context().addCookies([{ name: "e2e_other", value: dba, domain: "localhost", path: "/" }]);
  const none = await device(browser, request, {}, PHONE);
  await approves(none);
  await none.locator("#signinOther").click();
  await expect(none.locator("#who")).toHaveText(`@${handle}`);

  // In another devicebasedauth.org account: asked first, and nothing is made.
  const asked = await device(browser, request, { dba: `acct_${unique("stray")}` }, PHONE);
  await signInWithDba(asked);
  await asked.locator("#choiceExisting").click();
  await approves(asked);
  await asked.locator("#existingOther").click();
  await expect(asked.locator("#who")).toHaveText(`@${handle}`);

  // Already in a stray account with no handle.
  const stray = await device(browser, request, { dba: `acct_${unique("stray")}` }, PHONE);
  await signInWithDba(stray);
  await createNewAccount(stray);
  await stray.locator("#createExisting").click();
  await approves(stray);
  await stray.locator("#existingOther").click();
  await expect(stray.locator("#who")).toHaveText(`@${handle}`);
  expect((await accountOf(stray, request)).id).toBe((await accountOf(laptop, request)).id);

  // Signed in with Google or GitHub, which opens nothing here.
  const user = `user_${unique("pair")}`;
  const google = await device(browser, request, { clerk: user }, PHONE);
  await signInWithClerk(google, request, user);
  await google.locator("#choiceExisting").click();
  await approves(google);
  await google.locator("#existingOther").click();
  await expect(google.locator("#who")).toHaveText(`@${handle}`);
});

test("the console says which account it is on, and what linking another devicebasedauth.org account does", async ({ browser, request }) => {
  const person = async (name: string) => {
    const dba = `acct_${unique(name)}`, handle = unique(name);
    const page = await device(browser, request, { dba });
    await signInWithDba(page);
    await createNewAccount(page);
    await pickHandle(page, handle);
    return { dba, handle, page };
  };
  const mine = await person("mine"), other = await person("other");
  const { page } = mine;
  await expect(page.locator("#whoDba")).toHaveText(`devicebasedauth.org ${mine.dba}`);

  /** Presses Link while this browser is in `dba` at devicebasedauth.org; answers the question with `go`. */
  const link = async (dba: string, go = true) => {
    await page.context().addCookies([{ name: "e2e_dba", value: dba, domain: "localhost", path: "/" }]);
    let asked = "";
    page.once("dialog", (d) => { asked = d.message(); void (go ? d.accept() : d.dismiss()); });
    await page.locator('#tabs button[data-tab="devices"]').click();
    await expect(page.locator("#dbaStatus")).toContainText("Linked to");
    const answered = go ? page.waitForResponse((r) => r.url().endsWith("/v1/dba/link/finish")) : null;
    await page.locator("#dbaLink").click();
    await answered;
    return asked;
  };
  // One that opens another account here: refused, by name, and nothing changes.
  await link(other.dba);
  await expect(page.locator("#dbaMsg")).toContainText(`already opens another SubEtha account (@${other.handle})`);
  await expect(page.locator("#whoDba")).toContainText(mine.dba);
  await other.page.reload();
  await expect(other.page.locator("#who")).toHaveText(`@${other.handle}`);

  // A free one takes the place of the one linked, after asking.
  const fresh = `acct_${unique("fresh")}`;
  expect(await link(fresh, false)).toContain(`signing in with ${mine.dba} no longer opens this account`);
  await expect(page.locator("#whoDba")).toContainText(mine.dba);
  await link(fresh);
  await expect(page.locator("#dbaMsg")).toContainText(`${fresh} in place of ${mine.dba}`);
  await expect(page.locator("#whoDba")).toHaveText(`devicebasedauth.org ${fresh}`);

  // The old one is asked before anything is made, and the new one opens the account.
  const old = await device(browser, request, { dba: mine.dba });
  await signInWithDba(old);
  await expect(old.locator("#choiceWho")).toContainText(`${mine.dba}. It doesn't open an account here yet`);
  const phone = await device(browser, request, { dba: fresh }, PHONE);
  await signInWithDba(phone);
  await expect(phone.locator("#who")).toHaveText(`@${mine.handle}`);
});

test("a lost phone's sign-in is picked out and ended from another device", async ({ browser, request }) => {
  const dba = `acct_${unique("lost")}`, handle = unique("lost");
  const laptop = await device(browser, request, { dba });
  await signInWithDba(laptop);
  await createNewAccount(laptop);
  await pickHandle(laptop, handle);
  const phone = await device(browser, request, { dba }, PHONE);
  await signInWithDba(phone);
  await expect(phone.locator("#who")).toHaveText(`@${handle}`);

  await laptop.locator('#tabs button[data-tab="tokens"]').click();
  // In the iphone project the laptop is one too, so its own row is marked.
  await expect(laptop.locator("#tokenRows tr", { hasText: "(this browser)" })).toHaveCount(1);
  const lost = laptop.locator("#tokenRows tr", { hasText: "Console sign-in: Safari on iPhone", hasNotText: "(this browser)" });
  await expect(lost).toHaveCount(1);
  await lost.locator("button").click();
  await expect(lost).toContainText("revoked");

  await phone.reload();
  await expect(phone.locator("#signin")).toBeVisible();
  await expect(phone.locator("#app")).toBeHidden();
  await laptop.reload();
  await expect(laptop.locator("#who")).toHaveText(`@${handle}`);
  // The phone that replaces it signs in to the same account.
  const replacement = await device(browser, request, { dba }, PHONE);
  await signInWithDba(replacement);
  await expect(replacement.locator("#who")).toHaveText(`@${handle}`);
});
