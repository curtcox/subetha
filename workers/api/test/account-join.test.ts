// Bringing two accounts of one person together (ACCOUNT_MOVE_PLAN.md §6): everything goes to the one
// that stays, each way of signing in opens it, and the other closes and holds nothing.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { memberTopic } from "@subetha/sdk/chat";
import { generateDeviceKey } from "@subetha/sdk/protocol";
import { settleMoves } from "../src/account-moves.ts";
import { accountStub, type AccountDO } from "../src/durable/account.ts";
import { topicStub } from "../src/durable/topic.ts";
import type { Env } from "../src/types.ts";
import { accept, call, confirm, dryRun, moveAll, offer, person, stuck, type Account, type Json } from "./account-move-helpers.ts";
import { dbaDevice, dbaFetch, enrollDevice, linkDba, signIn } from "./dba.ts";
import { addSignin, auth, BASE, bootstrap, clerkJwt, publish } from "./helpers.ts";
import { chatDescribe, chatIt } from "./with-chat.ts";

const E = env as unknown as Env;
const account = async (token: string) => (await call(token, "GET", "/v1/account")).body;
const owner = async (topic: string) => (await topicStub(E, topic).getMeta())?.owner;
const post = async (token: string, topic: string) => (await publish(topic, "hi", auth(token))).status;
const all = { join: true };
const change = (plan: Json, kind: string) => plan.changes.filter((c: Json) => c.kind === kind).map((c: Json) => [c.what, c.result]);
const noDba = (...accounts: Account[]) => E.DB.batch(accounts.map((a) => E.DB.prepare("DELETE FROM dba_links WHERE account_id = ?").bind(a.account_id)));
const newToken = async (a: Account, name: string, scopes: string[], more: Json = {}): Promise<{ id: string; token: string }> => (await call(a.token, "POST", "/v1/tokens", { name, scopes, ...more })).body as never;
/** Tables with rows an account owns, or uses to get in. */
async function holds(id: string): Promise<string[]> {
  const count = async (table: string, where: string) => ((await E.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).bind(id).first<{ n: number }>())!.n ? [table] : []);
  return (await Promise.all([
    count("topics", "owner_account_id = ?"), count("topic_names", "owner_account_id = ?"), count("handles", "account_id = ?"), count("chat_workspaces", "owner_account_id = ?"), count("chat_members", "account_id = ?"),
    count("tokens", "account_id = ? AND revoked_at IS NULL"), count("devices", "account_id = ? AND revoked_at IS NULL"), count("endpoints", "account_id = ?"), count("files", "owner_account_id = ?"),
    count("account_signins", "account_id = ?"), count("ingest_sources", "account_id = ?"), count("personal_feeds", "account_id = ? AND revoked = 0"), count("push_credentials", "account_id = ?"), count("slack_teams", "account_id = ?"),
  ])).flat();
}

describe("bringing two accounts together", () => {
  it("lets each way of signing in open the account that stays, on every device", async () => {
    const a = await person("jn-old"), b = await person("jn-new");
    await addSignin(a.account_id, "user_jn-github");
    await noDba(a, b);
    await linkDba(a.account_id, "acct_jn_dba");
    const phone = await dbaDevice("acct_jn_dba");
    await publish("@jn-old/door", "ding", auth(a.token));
    const plan = (await dryRun(a, "@jn-new", all)).body;
    expect(plan).toMatchObject({ join: true, handle: "jn-old", money: true, topics: ["@jn-old/door"], blocked: [], paid_by: a.account_id });
    expect(plan.holdings).toEqual([expect.objectContaining({ id: a.account_id, topics: 1, signins: 3 })]);
    expect(change(plan, "signin")).toHaveLength(2);
    expect(await moveAll(a, b, all)).toMatchObject({ join: true });

    for (const user of ["user_jn-old", "user_jn-new", "user_jn-github"]) expect((await account(await clerkJwt(user))).id, user).toBe(b.account_id);
    expect(await (await signIn("acct_jn_dba")).json()).toMatchObject({ account_id: b.account_id, created: false });
    expect((await dbaFetch(phone, "/@jn-old/door", { method: "POST", body: "still" })).status).toBe(200);
    expect(await owner("@jn-old/door")).toBe(b.account_id);
    expect(await holds(a.account_id)).toEqual([]);
    expect((await call(a.token, "GET", "/v1/account")).status).toBe(401);
    expect(await account(b.token)).toMatchObject({ handle: "jn-new", other_handles: ["jn-old"] });
  });

  it("moves tokens that name their topics, narrows or ends the others, and moves the signing keys that are ticked", async () => {
    const a = await person("jt-old"), b = await person("jt-new");
    await publish("@jt-old/door", "ding", auth(a.token));
    const door = await newToken(a, "door", ["publish:@jt-old/door"], { total_cap_usd: 0.01 }), lent = await newToken(a, "lent", ["publish:@jt-old/ns_*"]);
    const wide = await newToken(a, "wide", ["publish"]), lost = await newToken(a, "lost", ["subscribe"]), admin = await newToken(a, "boss", ["admin"]);
    const kept = await generateDeviceKey(), gone = await generateDeviceKey();
    expect((await enrollDevice(a.account_id, kept, { name: "laptop" })).status).toBeLessThan(300);
    expect((await enrollDevice(a.account_id, gone, { name: "old phone" })).status).toBeLessThan(300);
    await noDba(a, b);
    await post(door.token, "@jt-old/door");
    const spent = (await accountStub(E, a.account_id).tokenTotals([door.id]))[door.id]!;
    expect(spent).toBeGreaterThan(0);

    const keep = [wide.id, kept.deviceId], plan = (await dryRun(a, "@jt-new", { ...all, keep })).body;
    expect(change(plan, "token")).toEqual(expect.arrayContaining([["door", "moves"], ["lent", "moves"], ["wide", "narrowed"], ["lost", "stops"], ["boss", "stops"]]));
    expect(change(plan, "key")).toEqual(expect.arrayContaining([["laptop", "moves"], ["old phone", "stops"]]));
    expect(plan.changes.find((c: Json) => c.what === "lost").id).toBe(lost.id); // it can be ticked
    expect(plan.changes.find((c: Json) => c.what === "boss").id).toBeUndefined();
    await moveAll(a, b, { ...all, keep });

    expect([await post(door.token, "@jt-old/door"), await post(lent.token, "@jt-old/ns_x"), await post(wide.token, "@jt-old/door"), await post(wide.token, "@jt-new/x")]).toEqual([200, 200, 200, 403]);
    for (const t of [lost, admin]) expect((await call(t.token, "GET", "/v1/whoami")).status).toBe(401);
    expect(await E.DB.prepare("SELECT total_cap_micros FROM tokens WHERE id = ?").bind(door.id).first()).toEqual({ total_cap_micros: 10_000 - spent });
    expect((await E.DB.prepare("SELECT account_id FROM devices WHERE id IN (?, ?) AND revoked_at IS NULL").bind(kept.deviceId, gone.deviceId).all()).results).toEqual([{ account_id: b.account_id }]);
  });

  it("with two devicebasedauth.org accounts, sends whoever signs in with the old one to the account that stays", async () => {
    const a = await person("jd-old", 0), b = await person("jd-new");
    await noDba(a, b);
    await linkDba(a.account_id, "acct_jd_old");
    await linkDba(b.account_id, "acct_jd_new");
    const phone = await dbaDevice("acct_jd_old");
    const plan = (await dryRun(a, "@jd-new", all)).body;
    expect(plan).toMatchObject({ money: false, blocked: [] });
    expect(change(plan, "signin")).toContainEqual(["devicebasedauth.org account acct_jd_old", "stops"]);
    await moveAll(a, b, all);
    const r = await signIn("acct_jd_old");
    expect([r.status, await r.json()]).toEqual([403, expect.objectContaining({ code: "account_merged", message: expect.stringContaining("@jd-new") })]);
    expect((await dbaFetch(phone, "/@jd-old/x", { method: "POST", body: "hi" })).status).toBe(403);
    expect(await (await signIn("acct_jd_new")).json()).toMatchObject({ account_id: b.account_id });
  });

  it("won't close an account that still has money, another handle, or a move under way", async () => {
    const a = await person("jr-old", 2), b = await person("jr-new");
    await noDba(a, b);
    await linkDba(a.account_id); await linkDba(b.account_id);
    expect((await dryRun(a, "@jr-new", all)).body.blocked).toEqual([expect.stringMatching(/still has \$2\.00.*transfer it in tally/)]);
    await noDba(a);
    await E.DB.prepare("INSERT INTO handles (handle, account_id, added_at) VALUES ('jr-extra', ?, 0)").bind(a.account_id).run();
    await E.CACHE.delete(`acct:${a.account_id}`);
    expect((await dryRun(a, "@jr-new", all)).body.blocked).toEqual([expect.stringContaining("@jr-old and @jr-extra")]);
    await E.DB.prepare("DELETE FROM handles WHERE handle = 'jr-extra'").run();
    await E.CACHE.delete(`acct:${a.account_id}`);
    await publish("@jr-old/t", "x", auth(a.token));
    await stuck(a, await person("jr-third"), "running", false);
    expect((await dryRun(a, "@jr-new", all)).body.blocked).toEqual([expect.stringContaining("under way")]);
    expect((await dryRun(a, "@jr-new", { join: "yes" })).status).toBe(400);
    expect((await dryRun(a, "@jr-new", { join: true, keep: [1] })).status).toBe(400);
  });

  it("shows the account that stays what both hold, and offers nothing once one is closed", async () => {
    const a = await person("jh-old"), b = await person("jh-new");
    await noDba(a, b);
    const move = await offer(a, b, all), seen = (await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body;
    expect(seen.holdings.map((h: Json) => h.handle)).toEqual(["jh-old", "jh-new"]);
    expect((await call(a.token, "GET", `/v1/account/moves/${move.id}`)).body.holdings).toHaveLength(1);
    expect((await accept(b, move)).body.state).toBe("done");
    expect((await dryRun(b, a.account_id, all)).body.blocked).toEqual(expect.arrayContaining([expect.stringContaining("is closed")]));
    // Its history can still be had, by the account it is part of now.
    const old = await call(b.token, "GET", `/v1/export?account=${a.account_id}`);
    expect(old.body.account).toMatchObject({ id: a.account_id, merged_into: b.account_id });
    expect((await call(b.token, "GET", `/v1/export?account=${(await bootstrap("jh-else")).account_id}`)).status).toBe(404);
  });

  it("hands over credit that never was in tally", async () => {
    const a = await person("jc-old"), b = await person("jc-new");
    await noDba(a, b);
    for (const [x, credit] of [[a, 120_000], [b, 50_000]] as const) {
      await runInDurableObject(accountStub(E, x.account_id) as unknown as DurableObjectStub<AccountDO>, async (o) => {
        Object.assign(o, { env: { ...E, ENVIRONMENT: "production" }, payerCache: null }); // where nobody pays for it
        o.ledger.adjust(credit, "gift", "invite credit");
      });
    }
    await moveAll(a, b, all);
    const [old, now] = [await accountStub(E, a.account_id).balance(), await accountStub(E, b.account_id).balance()];
    expect(old.available).toBe(0);
    expect(now.available).toBeGreaterThan(165_000); // less the price of the move
  });
});

chatDescribe("chat, when two accounts come together", () => {
  const members = async (token: string, ws: string) => Object.fromEntries((await call(token, "GET", `/v1/chat/${ws}/members`)).body.members.map((m: Json) => [m.handle, m.role]));
  const join = async (host: Account, ws: string, who: Account, handle: string) => {
    const inv = await call(host.token, "POST", `/v1/chat/${ws}/invites`, {});
    expect((await call(who.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle })).status).toBe(201);
  };
  const say = (token: string, ws: string, message: string) => call(token, "POST", `/v1/chat/${ws}/channels/general/messages`, { message });

  it("keeps the old account's workspace, and its place and direct messages everywhere", async () => {
    const a = await person("jw-old", 5), b = await person("jw-new", 5), host = await bootstrap("jw-host", 5);
    await noDba(a, b);
    for (const x of [a, host]) expect((await call(x.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    await join(host, "jw-host", a, "ann");
    const dm = await call(host.token, "POST", "/v1/chat/jw-host/dms", { members: ["ann"] });
    expect(dm.status, dm.text).toBeLessThan(300);
    const mail = "ep_jw_mail";
    await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES (?, ?, 'email', 'ann@example.com', '{}', 1, 1)").bind(mail, a.account_id).run();
    await say(host.token, "jw-host", "hello @ann");
    const inbox = memberTopic("jw-host", "ann");
    await expect.poll(() => owner(inbox)).toBe(host.account_id); // made by the mention
    expect((await call(a.token, "POST", "/v1/subscriptions", { topic: inbox, endpoint_id: mail })).status).toBeLessThan(300);

    expect((await call(a.token, "POST", "/v1/chat/jw-old/channels", { name: "secret", encrypted: true })).status).toBe(201);

    const plan = (await dryRun(a, "@jw-new", all)).body;
    expect(change(plan, "encrypted")).toEqual([["1 encrypted room in @jw-old", "stops"]]);
    expect(change(plan, "workspace")).toHaveLength(1);
    expect(change(plan, "member")).toEqual([["@ann in @jw-host", "moves"]]);
    await moveAll(a, b, all);

    expect(await members(b.token, "jw-old")).toEqual({ "jw-old": "owner" });
    expect(await members(b.token, "jw-host")).toEqual({ "jw-host": "owner", ann: "member" });
    expect((await say(b.token, "jw-host", "it's me")).body.from).toMatchObject({ handle: "ann" });
    expect((await call(b.token, "GET", "/v1/chat/jw-host/dms")).body.dms).toHaveLength(1);
    // Mentions reach the same inbox and address.
    expect((await E.DB.prepare("SELECT e.account_id FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE s.topic = ?").bind(inbox).all()).results).toEqual([{ account_id: b.account_id }]);
    expect((await publish(inbox, "x", auth(b.token))).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/${inbox}/json?poll=1`, { headers: auth(b.token) })).status).toBe(200);
    expect(await holds(a.account_id)).toEqual([]);
  });

  it("makes one member of two in the same workspace", async () => {
    const a = await person("jm-old", 5), b = await person("jm-new", 5), host = await bootstrap("jm-host", 5);
    await noDba(a, b);
    await call(host.token, "POST", "/v1/chat/workspaces", {});
    await join(host, "jm-host", a, "work");
    await join(host, "jm-host", b, "home");
    await call(a.token, "POST", "/v1/chat/jm-host/channels", { name: "plans", private: true });
    await moveAll(a, b, all);
    expect(await members(b.token, "jm-host")).toEqual({ "jm-host": "owner", home: "member" });
    expect((await call(b.token, "POST", "/v1/chat/jm-host/channels/plans/messages", { message: "mine now" })).status).toBe(200);
  });
});

describe("a joining that is interrupted", () => {
  /** The relay's bindings, which stop working after so many database calls: a request that dies there. */
  function dyingAfter(calls: number): { env: Env; died: () => boolean } {
    let left = calls, died = false;
    const guard = <T extends object>(target: T, methods: string[]): T => new Proxy(target, { get(o, key) {
      const v = Reflect.get(o, key) as unknown;
      if (typeof v !== "function") return v;
      if (!methods.includes(String(key))) return v.bind(o);
      return (...args: unknown[]) => { if (left-- <= 0) { died = true; throw new Error("died here"); } return v.apply(o, args); };
    } });
    return { env: { ...E, DB: guard(E.DB, ["prepare", "batch"]) }, died: () => died };
  }

  chatIt("is finished correctly wherever it stopped", async () => {
    const a = await person("ji-old", 5), b = await person("ji-new", 5);
    await noDba(a, b);
    await linkDba(a.account_id, "acct_ji");
    await call(a.token, "POST", "/v1/chat/workspaces", {});
    await publish("@ji-old/door", "ding", auth(a.token));
    const door = await newToken(a, "door", ["publish:@ji-old/door"]);
    await E.DB.prepare("DELETE FROM account_move_items").run();
    await E.DB.prepare("DELETE FROM account_moves").run();
    const id = await stuck(a, b, "running", false, { ...all, handle: "ji-old" }), moves = E.DB.prepare("SELECT state FROM account_moves WHERE id = ?").bind(id);
    await E.DB.prepare("INSERT OR IGNORE INTO account_move_items (topic, move_id) VALUES (?1, ?2), ('dba:acct_ji', ?2)").bind(`join:${id}`, id).run();
    let stops = 0;
    for (let calls = 3; calls < 400; calls += 3) {
      const dying = dyingAfter(calls);
      await settleMoves(dying.env).catch(() => {});
      if (dying.died()) stops++;
      await E.DB.prepare("UPDATE account_move_items SET claimed_at = NULL").run();
      if ((await moves.first<{ state: string }>())!.state === "done") break;
    }
    expect((await moves.first<{ state: string }>())!.state).toBe("done");
    expect(stops).toBeGreaterThan(8);
    expect(await holds(a.account_id)).toEqual([]);
    for (const t of ["@ji-old/door", "@ji-old/c_general"]) expect(await owner(t)).toBe(b.account_id);
    expect(await post(door.token, "@ji-old/door")).toBe(200);
    expect((await account(await clerkJwt("user_ji-old"))).id).toBe(b.account_id);
    expect(await (await signIn("acct_ji")).json()).toMatchObject({ account_id: b.account_id });
  });

  it("takes along what the old account made meanwhile", async () => {
    const a = await person("jl-old"), b = await person("jl-new");
    await noDba(a, b);
    const move = await offer(a, b, all);
    const { confirmation } = (await confirm(b, move.plan_hash)).body;
    await publish("t_abcdefghijklmnopqrstuvwxyz", "made after the offer", auth(a.token));
    const r = await call(b.token, "POST", `/v1/account/moves/${move.id}/accept`, { plan_hash: move.plan_hash, confirmation });
    expect(r.status, r.text).toBe(200);
    for (let n = 0; n < 4; n++) await call(b.token, "GET", `/v1/account/moves/${move.id}`);
    expect((await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.state).toBe("done");
    expect(await owner("t_abcdefghijklmnopqrstuvwxyz")).toBe(b.account_id);
  });
});
