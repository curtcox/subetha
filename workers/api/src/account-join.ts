// Bringing two accounts of one person together (ACCOUNT_MOVE_PLAN.md §6): a move of everything the
// old account has, which ends by closing it. This is what is particular to that: its tokens, keys,
// sign-ins and places in chat, and the closing. account-moves.ts runs it as the last step of the move.
import { deleteAccountResources, endAccess } from "./account-close.ts";
import { endpointRows } from "./account-move-endpoints.ts";
import { linkOf } from "./account-move-money.ts";
import type { MoveItem } from "./account-move-plan.ts";
import { joinItem, moveQueries, type MoveSpec } from "./account-move-queries.ts";
import { closeSigninStreams, MAX_SIGNINS, signinQueries, type SigninRow } from "./account-signins.ts";
import { audit, getAccount, heldHandles, meHandle, setMergedInto } from "./accounts.ts";
import { personalFeedQueries } from "./chat/personal-feeds.ts";
import { chatMemberQueries } from "./chat-directory-queries.ts";
import { dropLinkCache } from "./dba.ts";
import { deviceQueries } from "./device-queries.ts";
import { accountStub } from "./durable/account.ts";
import { workspaceStub } from "./durable/workspace.ts";
import { syncTopicSubscriptions } from "./endpoint-model.ts";
import { unwrap } from "./errors.ts";
import { fileQueries } from "./file-queries.ts";
import { topicNameQueries } from "./names.ts";
import { pushCredentialQueries } from "./push-credentials.ts";
import { slackQueries } from "./slack-routes.ts";
import { tokenQueries } from "./token-queries.ts";
import { tokensRevoked } from "./token-revoke.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Env, TopicPolicy } from "./types.ts";

/** A device was in use if it was seen this lately. */
const IN_USE_MS = 30 * 86_400_000;
/** A token that could use every topic is narrowed to the topics that move, unless they are more than this. */
const MAX_NARROWED = 50;

interface TokenRow { id: string; name: string; scopes: string; total_cap_micros: number | null }
interface DeviceRow { id: string; name: string | null; dba_device: string | null; last_seen_at: number | null }

/** A signing key, not a device that signs in through devicebasedauth.org. */
const isKey = (d: DeviceRow) => !d.id.startsWith("dba:");

const activeTokens = async (env: Env, account: string) => (await tokenQueries.activeForAccount(env.DB).bind(account, Date.now()).all<TokenRow>()).results;
const devicesInUse = async (env: Env, account: string) => (await deviceQueries.inUse(env.DB).bind(account).all<DeviceRow>()).results;
const signinsOf = async (env: Env, account: string) => (await signinQueries.forAccount(env.DB).bind(account).all<SigninRow>()).results;
const membershipsOf = async (env: Env, account: string) => (await chatMemberQueries.membershipsForAccount(env.DB).bind(account).all<{ workspace: string; handle: string }>()).results;

/**
 * The scopes a token has in the account it goes to, or null when it can't go. One that names its
 * topics keeps its scopes; one for every topic is limited to those that move with it.
 */
function movedScopes(scopes: string[], spec: MoveSpec): { scopes: string[]; narrowed: boolean } | null {
  if (scopes.some((s) => s === "*" || s === "admin")) return null;
  const prefix = spec.handle === undefined ? null : `@${spec.handle}/`;
  const all = [...(prefix ? [`${prefix}*`] : []), ...spec.topics.filter((t) => !prefix || !t.startsWith(prefix))];
  let narrowed = false;
  const out = scopes.flatMap((s) => {
    const [action, pattern] = [s.split(":")[0]!, s.includes(":") ? s.slice(s.indexOf(":") + 1) : "*"];
    if (pattern !== "*") return [s];
    narrowed = true;
    return action === "topics" ? [] : all.map((t) => `${action}:${t}`);
  });
  return out.length && (!narrowed || all.length <= MAX_NARROWED) ? { scopes: [...new Set(out)], narrowed } : null;
}

/** What happens to the old account's credentials, sign-ins and places in chat. */
export async function joinItems(env: Env, from: string, to: string, spec: MoveSpec): Promise<MoveItem[]> {
  const keep = new Set(spec.join!.keep), out: MoveItem[] = [];
  const [tokens, devices, signins, places, mine, link] = await Promise.all([
    activeTokens(env, from), devicesInUse(env, from), signinsOf(env, from), membershipsOf(env, from), membershipsOf(env, to), linkOf(env, from),
  ]);
  const add = (item: Omit<MoveItem, "topic">) => out.push({ topic: "", ...item });
  for (const t of tokens) {
    const moved = movedScopes(JSON.parse(t.scopes) as string[], spec), what = t.name || t.id;
    if (!moved) add({ kind: "token", what, result: "stops", why: "it could do anything in the old account; make a new one" });
    else if (!moved.narrowed) add({ kind: "token", what, result: "moves", why: "the same secret goes on working" });
    else if (keep.has(t.id)) add({ kind: "token", what, id: t.id, result: "narrowed", why: "the same secret goes on working, for the topics that move only" });
    else add({ kind: "token", what, id: t.id, result: "stops", why: "it works for every topic; keep it to limit it to the topics that move" });
  }
  for (const d of devices.filter(isKey)) {
    if (d.dba_device && spec.dba_account) add({ kind: "key", what: d.name || d.id, result: "moves", why: "with the devicebasedauth.org device it belongs to" });
    else add({ kind: "key", what: d.name || d.id, id: d.id, ...(keep.has(d.id) ? { result: "moves", why: "it can then do in the other account whatever a signing key can" } : { result: "stops", why: "keep it if you still have this device" }) });
  }
  const signedIn = devices.filter((x) => !isKey(x)).length;
  if (link && !spec.dba_account) {
    add({ kind: "signin", what: `devicebasedauth.org account ${link}`, result: "stops", why: `an account has one, and the other already does${signedIn ? `; ${signedIn} device${signedIn === 1 ? "" : "s"} signed in with it stop${signedIn === 1 ? "s" : ""}` : ""}` });
  }
  for (const s of signins) add({ kind: "signin", what: s.name || "Google or GitHub sign-in", result: "moves", why: "it opens the other account" });
  for (const p of places) {
    if (p.workspace === spec.handle) continue; // goes with the handle
    add({ kind: "member", what: `@${p.handle} in @${p.workspace}`, result: "moves", ...(mine.some((m) => m.workspace === p.workspace) ? { why: "you are in it with both accounts; they become one member" } : {}) });
  }
  const encrypted = await Promise.all(places.map(async (p) => ({ ws: p.workspace, rooms: await workspaceStub(env, p.workspace).encryptedRooms(from) })));
  for (const { ws, rooms } of encrypted) {
    if (rooms) add({ kind: "encrypted", what: `${rooms} encrypted room${rooms === 1 ? "" : "s"} in @${ws}`, result: "stops", why: "what is in them can be read only by devices that have the keys, or get them from someone else who is in the room" });
  }
  return out;
}

/** What an account holds, to choose which of two should stay. */
export async function holdings(env: Env, id: string) {
  const [acct, topics, tokens, devices, signins, places, link] = await Promise.all([
    getAccount(env, id), ownTopics(env, id), activeTokens(env, id), devicesInUse(env, id), signinsOf(env, id), membershipsOf(env, id), linkOf(env, id),
  ]);
  const seen = devices.map((d) => d.last_seen_at ?? 0), last = Math.max(0, ...seen);
  return {
    id, handle: meHandle(acct), created_at: acct?.created_at ?? 0, topics: topics.length, tokens: tokens.length, devices: devices.length,
    devices_in_use: seen.filter((t) => t > Date.now() - IN_USE_MS).length, last_device_at: last || null, signins: signins.length + (link ? 1 : 0), workspaces: places.map((p) => p.workspace),
  };
}

/** The account's topics and global names, without chat rooms, which are their workspace's. */
async function ownTopics(env: Env, account: string): Promise<string[]> {
  const [topics, names] = await Promise.all([
    topicQueries.exportForOwner(env.DB).bind(account).all<{ name: string; policy: string }>(),
    topicNameQueries.exportForOwner(env.DB).bind(account).all<{ name: string }>(),
  ]);
  return [...new Set([...topics.results.filter((t) => !(JSON.parse(t.policy) as TopicPolicy).chat).map((t) => t.name), ...names.results.map((n) => n.name)])];
}

/** What keeps two accounts from being brought together now. */
export async function whyNotJoin(env: Env, from: string, to: string): Promise<string[]> {
  const out: string[] = [];
  const [handles, theirs, ours, giverPays, receiverPays, running] = await Promise.all([
    getAccount(env, from).then(heldHandles), signinsOf(env, from), signinsOf(env, to), linkOf(env, from), linkOf(env, to), moveQueries.running(env.DB).bind(from).first<{ id: string }>(),
  ]);
  if (handles.length > 1) out.push(`the old account holds ${handles.map((h) => `@${h}`).join(" and ")}; move all but one of them first`);
  if (theirs.length + ours.length > MAX_SIGNINS) out.push(`an account can have ${MAX_SIGNINS} sign-ins, and these have more together; remove some first`);
  if (running) out.push("another move of the old account is still under way");
  if (giverPays && receiverPays) {
    // Transferred by the person in tally: closing it would leave the money where nothing spends it.
    const { available } = await accountStub(env, from).balance();
    if (available > 0) out.push(`the old account still has $${(available / 1e6).toFixed(available < 10_000 ? 6 : 2)} to spend here; take it back and transfer it in tally first (see Billing), or spend it`);
  }
  return out;
}

/** The last step: what is left goes along, and the old account closes. It can be repeated. */
export async function joinAccounts(env: Env, move: { id: string; from: string; to: string }, spec: MoveSpec): Promise<void> {
  const { from, to } = move, db = env.DB, giver = accountStub(env, from), acct = (await getAccount(env, from))!;
  // From here on nobody can sign in to it, so nothing new appears once its credentials have ended.
  await setMergedInto(env, from, to);
  const link = await linkOf(env, from);
  if (link) await dropLinkCache(env, link);

  const keep = new Set(spec.join!.keep), moved: string[] = [], rows: D1PreparedStatement[] = [];
  const tokens = await activeTokens(env, from), spent = await giver.tokenTotals(tokens.map((t) => t.id));
  for (const t of tokens) {
    const now = movedScopes(JSON.parse(t.scopes) as string[], spec);
    if (!now || (now.narrowed && !keep.has(t.id))) continue;
    const cap = t.total_cap_micros === null ? null : Math.max(0, t.total_cap_micros - (spent[t.id] ?? 0));
    rows.push(tokenQueries.changeAccount(db).bind(t.id, from, to, JSON.stringify(now.scopes), cap));
    moved.push(t.id);
  }
  for (const d of await devicesInUse(env, from)) if (isKey(d) && keep.has(d.id)) rows.push(deviceQueries.changeAccount(db).bind(d.id, from, to));
  const signins = await signinsOf(env, from);
  rows.push(signinQueries.changeAccount(db).bind(from, to, Date.now()), personalFeedQueries.changeAccount(db).bind(from, to), fileQueries.changeAccount(db).bind(from, to));
  await db.batch(rows);
  // What they have open was opened for the old account: they connect again.
  await tokensRevoked(env, to, moved, "this account is now part of another; connect again", 1012);
  for (const s of signins) await closeSigninStreams(env, to, s.signin_id);
  await endAccess(env, acct);

  const left = await ownTopics(env, from);
  if (left.length) {
    await moveQueries.addItems(db).bind(move.id, JSON.stringify(left)).run();
    throw new Error("topics were made while the accounts were brought together; they go first");
  }
  const teams = new Set<string>();
  for (const { workspace } of await membershipsOf(env, from)) {
    const { inbox } = unwrap(await workspaceStub(env, workspace).joinMember(from, to));
    if (inbox) await moveInbox(env, inbox, from, to, teams);
  }
  await deleteAccountResources(env, from);
  await db.batch([pushCredentialQueries.deleteForAccount(db).bind(from), slackQueries.deleteTeamsForAccount(db).bind(from)]);
  await giver.payerChanged(true); // what it held of a tally allowance goes back there
  // Credit it was given here without anyone to pay for it (chat invites, a sold name) isn't in tally.
  await accountStub(env, to).takeOver(await giver.handOver(joinItem(move.id)));
  await audit(env, from, "system", "account.merged", { into: to, move: move.id });
}

/** The endpoints a member had its chat notifications sent to. */
export async function moveInbox(env: Env, inbox: string, from: string, to: string, teams: ReadonlySet<string>): Promise<void> {
  const { rows } = await endpointRows(env, inbox, from, to, new Set([inbox]), teams);
  if (rows.length) await env.DB.batch(rows);
  await syncTopicSubscriptions(env, inbox);
}
