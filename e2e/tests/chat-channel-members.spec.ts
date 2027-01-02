// Adding workspace members to a private channel in the app (spec/chat.md §2.2): a member who made
// the channel finds people in the workspace and adds them; an admin in the channel can remove them.
import { expect, test } from "@playwright/test";
import { auth, bootstrap, type DevAccount } from "./helpers.ts";
import { chatAs } from "./people.ts";

const SHOTS = process.env.E2E_SCREENSHOTS;

test("a member adds people from the workspace to a private channel; an admin removes one", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const carol = await bootstrap(request, 5);
  const dave = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Members Co" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  for (const [who, handle] of [[bob, "bob"], [carol, "carol"]] as const) {
    expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(who.token), data: { code: invite.code, handle } })).status()).toBe(201);
  }
  const guests = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: { role: "guest" } })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(dave.token), data: { code: guests.code, handle: "dave" } })).status()).toBe(201);

  // Bob, a plain member, makes a private channel. Only he is in it, and the room says so.
  const b = await chatAs(browser, bob);
  await b.goto(`/chat/@${ws}/general`);
  await b.getByRole("button", { name: "Create a channel" }).click();
  // The form checks the name before the relay does, and says what's wrong with it.
  const name = b.getByLabel("Channel name"), create = b.getByRole("button", { name: "Create", exact: true });
  const problem = () => name.evaluate((el: HTMLInputElement) => el.validationMessage);
  await name.fill("2027 plans");
  expect(await problem()).toContain("Start with a letter");
  await create.click();
  await expect(name).toBeVisible(); // not sent
  await name.fill("#Plans");
  expect(await problem()).toBe("");
  await b.getByRole("checkbox", { name: "Private" }).check();
  await create.click();
  await expect(b.locator("#roomTitle")).toHaveText("🔒 plans");
  await expect(b.locator("#aloneInChannel")).toContainText("Only you are in 🔒 plans");
  await expect(b.locator("#roomMembersBtn")).toContainText("1 · Add people");
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/private-channel-alone.png` });

  // He opens the members panel from the room, finds Carol and adds her; the guest needs an admin.
  await b.locator("#aloneAddBtn").click();
  await expect(b.locator("#membersTitle")).toHaveText("Members of 🔒 plans");
  await expect(b.locator("#channelMemberList li")).toHaveCount(1);
  await expect(b.locator("#channelCandidates input[value=dave]")).toBeDisabled();
  await expect(b.locator(`#channelCandidates input[value=${ws}]`)).toBeEnabled();
  await b.locator("#channelAddFilter").fill("car");
  await expect(b.locator("#channelCandidates li")).toHaveCount(1);
  await b.getByRole("checkbox", { name: /@carol/ }).check();
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/channel-members-add.png` });
  await b.locator("#channelAddBtn").click();
  await expect(b.locator(".toast")).toContainText("Added @carol to #plans");
  await expect(b.locator("#channelMemberList")).toContainText("@carol");
  await expect(b.locator("#channelMemberList li")).toHaveCount(2);
  // Bob isn't an admin: he can't remove people.
  await expect(b.locator("#channelMemberList").getByRole("button", { name: /Remove/ })).toHaveCount(0);

  // Alice is added too. Closing the panel shows the room with the new count.
  await b.locator("#channelAddFilter").fill("");
  await b.getByRole("checkbox", { name: `@${ws}` }).check();
  await expect(b.locator("#channelAddBtn")).toHaveText(`Add @${ws} to 🔒 plans`);
  await b.locator("#channelAddBtn").click();
  await expect(b.locator("#channelMemberList li")).toHaveCount(3);
  await b.getByRole("button", { name: "Close" }).click();
  await expect(b.locator("#roomMembersBtn")).toContainText("3");
  await expect(b.locator("#aloneInChannel")).toHaveCount(0);

  // Carol now has the channel; the guest doesn't.
  const list = async (who: DevAccount) => ((await (await request.get(`/v1/chat/${ws}/channels`, { headers: auth(who.token) })).json()) as { channels: { name: string; member: boolean }[] }).channels;
  expect((await list(carol)).find((c) => c.name === "plans")?.member).toBe(true);
  expect((await list(dave)).find((c) => c.name === "plans")).toBeUndefined();

  // Alice, an admin, may pick the guest, but the channel's policy doesn't allow guests yet: the
  // panel says why. She removes Carol.
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/plans`);
  await a.locator("#roomMembersBtn").click();
  await expect(a.locator("#guestNote")).toContainText("policy allows guests");
  if (SHOTS) {
    await a.setViewportSize({ width: 412, height: 915 });
    await a.screenshot({ path: `${SHOTS}/channel-members-phone.png`, fullPage: true });
    await a.setViewportSize({ width: 1280, height: 720 });
  }
  await a.getByRole("checkbox", { name: /@dave/ }).check();
  await a.locator("#channelAddBtn").click();
  await expect(a.locator(".toast")).toContainText("Couldn't add @dave");
  await expect(a.locator("#channelMemberList")).not.toContainText("@dave");
  await a.getByRole("button", { name: "Remove @carol from plans" }).click();
  await expect(a.locator(".toast")).toContainText("Removed @carol from #plans");
  await expect(a.locator("#channelMemberList")).not.toContainText("@carol");
  await expect(a.locator("#channelMemberList").getByRole("button", { name: `Remove @${ws} from plans` })).toHaveCount(0);
  expect((await list(carol)).find((c) => c.name === "plans")).toBeUndefined();
  expect((await list(dave)).find((c) => c.name === "plans")).toBeUndefined();
});

test("when everyone in the workspace is in the channel, the panel points to invite links", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: {} })).status()).toBe(201);
  expect((await request.post(`/v1/chat/${ws}/channels`, { headers: auth(alice.token), data: { name: "solo", private: true } })).status()).toBe(201);
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/solo`);
  await a.locator("#aloneAddBtn").click();
  await expect(a.locator("#everyoneHere")).toContainText(`Everyone in @${ws} is already in 🔒 solo`);
  await a.locator("#everyoneHere").getByRole("button", { name: /Invite people/ }).click();
  await expect(a.locator("#createInvite")).toBeVisible();
});
