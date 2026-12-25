// What a move between two accounts would change (ACCOUNT_MOVE_PLAN.md §3): the dry run both sides
// see, and the same rules for the move itself (account-moves.ts).
import { actionPriceMicros } from "@subetha/pricing";
import { roomsOf } from "./account-move-handle.ts";
import { joinItems, whyNotJoin } from "./account-join.ts";
import { linkOf } from "./account-move-money.ts";
import { handleItem, moneyItem, type MoveSpec } from "./account-move-queries.ts";
import { signinQueries } from "./account-signins.ts";
import { accountQueries, accountTier, getAccount, heldHandles, meHandle } from "./accounts.ts";
import { chatWorkspaceQueries } from "./chat-directory-queries.ts";
import { sha256Hex } from "./crypto.ts";
import { INTL_COUNTRIES, phoneCountry } from "./delivery/destinations.ts";
import { optedCountries, publicEndpoint, type EndpointRecord } from "./endpoint-model.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { ApiError } from "./errors.ts";
import { fileQueries } from "./file-queries.ts";
import { sessionQueries } from "./guarded-voice-sessions.ts";
import { ingestSourceQueries } from "./ingest.ts";
import { topicKeyQueries } from "./keys.ts";
import { topicNameQueries } from "./names.ts";
import { PRICES } from "./price-table.ts";
import { slackQueries } from "./slack-routes.ts";
import { topicQueries } from "./topic-queries.ts";
import { transformQueries } from "./transform-queries.ts";
import type { Env, TopicPolicy } from "./types.ts";

const MAX_MOVE_TOPICS = 1000;
/** Handles an account can hold besides its own. */
const MAX_OTHER_HANDLES = 5;

/** One thing that depends on a topic that moves. `stops`: it stays behind, or waits for the new owner. */
export interface MoveItem {
  kind: "handle" | "workspace" | "link" | "name" | "endpoint" | "source" | "slack" | "transform" | "forward" | "dead_letter" | "token" | "key" | "signin" | "member" | "encrypted";
  topic: string;
  /** What it is: an address (masked), a webhook source's name, another topic. */
  what: string;
  result: "moves" | "copied" | "narrowed" | "stops";
  why?: string;
  /** For something that moves only if the person says so (`keep`). */
  id?: string;
}

export interface MovePlan {
  spec: MoveSpec;
  items: MoveItem[];
  price_usd_micros: number;
  /** Which account pays: the one that gets the topics, unless its money only comes with this move. */
  payer: string;
  hash: string;
  /** Why it can't move right now. */
  blocked: string[];
  /** For the account that gives. */
  notes: string[];
}

export interface MovingEndpoint extends EndpointRecord { subscription_id: string; topic: string; topics: string }
export interface MovingBinding { team_id: string; channel: string; topic: string; endpoint_id: string | null }
interface EndpointConfig { format?: string; credential_id?: string; team_id?: string; inbound_topic?: string }

/**
 * Whether an endpoint on a topic that moves goes along. It is copied when it is also needed where it
 * is: another topic that stays uses it, or what arrives from it goes to one.
 */
export function endpointFate(e: MovingEndpoint, moving: ReadonlySet<string>, teams: ReadonlySet<string>): Pick<MoveItem, "result" | "why"> {
  const config = JSON.parse(e.config || "{}") as EndpointConfig;
  const stops = (why: string) => ({ result: "stops" as const, why });
  if (e.owner_device) return stops("it belongs to a device or app that is signed in to the other account; set it up again there");
  if (!e.verified_at) return stops("its address was never confirmed");
  if (config.format === "as_me" || config.format === "app") return stops("it acts as you at devicebasedauth.org; approve a new one from the new account");
  if (config.credential_id) return stops("it uses the other account's push credentials");
  if (e.kind === "slack" && !teams.has(config.team_id ?? "")) return stops("the new account isn't connected to that Slack workspace");
  if (e.kind === "topic" && !moving.has(e.address)) return stops("it forwards to a topic that stays");
  const only = (JSON.parse(e.topics) as string[]).every((t) => moving.has(t)) && (!config.inbound_topic || moving.has(config.inbound_topic));
  return { result: only ? "moves" : "copied" };
}

export const slackTeams = async (env: Env, account: string): Promise<Set<string>> =>
  new Set((await slackQueries.teamsOf(env.DB).bind(account).all<{ team_id: string }>()).results.map((t) => t.team_id));

/** The account a person names as `@handle`, `handle` or its id. */
export async function accountNamed(env: Env, named: unknown): Promise<string> {
  if (typeof named !== "string" || !named || named.length > 100) throw new ApiError("bad_request", "to is required: the other account's @handle or id");
  const id = named.startsWith("acct_") ? named : (await accountQueries.idByHandle(env.DB).bind(named.replace(/^@/, "")).first<{ id: string }>())?.id;
  if (!id || !(await getAccount(env, id))) throw new ApiError("not_found", `there is no account ${named}`);
  return id;
}

/** The account's topics and global names, but for chat rooms, which go with their workspace. */
async function movable(env: Env, account: string) {
  const topics = (await topicQueries.exportForOwner(env.DB).bind(account).all<{ name: string; policy: string }>()).results
    .map((t) => ({ name: t.name, policy: JSON.parse(t.policy) as TopicPolicy }));
  const names = (await topicNameQueries.exportForOwner(env.DB).bind(account).all<{ name: string }>()).results.map((n) => n.name);
  return { topics, names };
}

/** Reads what to move from a request: `topics`, a list or "all", `handle`, `money` and `keep_access`. */
export async function readSpec(env: Env, from: string, to: string, body: { topics?: unknown; handle?: unknown; money?: unknown; keep_access?: unknown; join?: unknown; keep?: unknown }): Promise<MoveSpec> {
  if (body.join !== undefined && typeof body.join !== "boolean") throw new ApiError("bad_request", "join must be true or false");
  if (body.join) return await readJoin(env, from, to, body.keep);
  const own = await movable(env, from);
  const handle = body.handle === undefined ? undefined : String(body.handle).replace(/^@/, "");
  if (handle !== undefined && !heldHandles(await getAccount(env, from)).includes(handle)) throw new ApiError("not_found", `@${handle} isn't a handle of this account`);
  if (body.money !== undefined && typeof body.money !== "boolean") throw new ApiError("bad_request", "money must be true or false");
  const dbaAccount = body.money ? await linkOf(env, from) : null;
  if (body.money && !dbaAccount) throw new ApiError("conflict", "this account has no devicebasedauth.org account, so it has no money to move");
  const chat = new Set(own.topics.filter((t) => t.policy.chat).map((t) => t.name));
  const have = new Set([...own.topics.map((t) => t.name).filter((t) => !chat.has(t)), ...own.names]);
  let topics: string[];
  if (body.topics === "all") topics = [...have];
  else {
    if (!Array.isArray(body.topics) || !body.topics.every((t) => typeof t === "string")) throw new ApiError("bad_request", 'topics must be a list of topics, or "all"');
    topics = [...new Set(body.topics as string[])];
    const room = topics.find((t) => chat.has(t));
    if (room) throw new ApiError("bad_request", `${room} is a chat room; it moves with its workspace's handle`);
    const missing = topics.find((t) => !have.has(t));
    if (missing) throw new ApiError("not_found", `${missing} isn't a topic of this account`);
  }
  if (!topics.length && handle === undefined && !dbaAccount) throw new ApiError("bad_request", "there is nothing to move");
  if (topics.length > MAX_MOVE_TOPICS) throw new ApiError("bad_request", `one move takes at most ${MAX_MOVE_TOPICS} topics; move them in parts`);
  if (body.keep_access !== undefined && typeof body.keep_access !== "boolean") throw new ApiError("bad_request", "keep_access must be true or false");
  return { topics: topics.sort(), keep_access: body.keep_access !== false, ...(handle === undefined ? {} : { handle }), ...(dbaAccount ? { dba_account: dbaAccount } : {}) };
}

/** To bring two accounts together, everything moves; the money only if the other has no one to pay. */
async function readJoin(env: Env, from: string, to: string, keep: unknown = []): Promise<MoveSpec> {
  if (!Array.isArray(keep) || keep.length > 1000 || !keep.every((k) => typeof k === "string" && k.length <= 200)) throw new ApiError("bad_request", "keep must be a list of ids from the plan");
  const [own, acct, theirs, ours] = await Promise.all([movable(env, from), getAccount(env, from), linkOf(env, from), linkOf(env, to)]);
  const topics = [...new Set([...own.topics.filter((t) => !t.policy.chat).map((t) => t.name), ...own.names])].sort();
  if (topics.length > MAX_MOVE_TOPICS) throw new ApiError("bad_request", `one move takes at most ${MAX_MOVE_TOPICS} topics; move some of them first`);
  const [handle] = heldHandles(acct);
  return { topics, keep_access: false, ...(handle === undefined ? {} : { handle }), ...(theirs && !ours ? { dba_account: theirs } : {}), join: { keep: [...new Set(keep as string[])].sort() } };
}

export async function planMove(env: Env, from: string, to: string, spec: MoveSpec): Promise<MovePlan> {
  const moving = new Set(spec.topics), list = JSON.stringify(spec.topics);
  const [own, teams, endpoints, forwards, bindings, sources, transforms, files, keys, blocked, workspace] = await Promise.all([
    movable(env, from), slackTeams(env, to),
    endpointQueries.onTopics(env.DB).bind(list, from).all<MovingEndpoint>(),
    endpointQueries.forwardsInto(env.DB).bind(list, from).all<{ topic: string; target: string }>(),
    slackQueries.bindingsOnTopics(env.DB).bind(list, from).all<MovingBinding>(),
    ingestSourceQueries.exportForAccount(env.DB).bind(from).all<{ topic: string; provider: string; name: string }>(),
    transformQueries.listForAccount(env.DB).bind(from).all<{ topic: string }>(),
    fileQueries.countOnTopics(env.DB).bind(list, from).first<{ n: number }>(),
    topicKeyQueries.countOnTopics(env.DB).bind(list, from).first<{ n: number }>(),
    whyNot(env, from, to, spec),
    spec.handle === undefined ? null : chatWorkspaceQueries.exists(env.DB).bind(spec.handle).first(),
  ]);
  const items: MoveItem[] = [], { handle } = spec;
  if (handle !== undefined) items.push({ kind: "handle", topic: handleItem(handle), what: `@${handle}`, result: "moves" });
  if (workspace) items.push({ kind: "workspace", topic: handleItem(handle!), what: `the chat workspace @${handle}, with its rooms`, result: "moves" });
  if (spec.dba_account) {
    const [giver, receiver] = await Promise.all([getAccount(env, from), getAccount(env, to)]);
    const me = meHandle(receiver) ?? handle, was = meHandle(giver);
    items.push({ kind: "link", topic: moneyItem(spec.dba_account), what: `the devicebasedauth.org account ${spec.dba_account}, which pays`, result: "moves",
      why: `its devices, apps and AI clients then act for the account that gets it${me === was ? "" : `, where @me/ means ${me ? `@${me}/` : "nothing until it has a handle"}`}; push addresses, transforms and voice credentials set up with it are set up again` });
  }
  const topics = new Map(own.topics.map((t) => [t.name, t.policy]));
  for (const name of own.names) if (moving.has(name)) items.push({ kind: "name", topic: name, what: name, result: "moves" });
  for (const e of endpoints.results) items.push({ kind: "endpoint", topic: e.topic, what: `${e.kind} ${publicEndpoint(e).address}`, ...endpointFate(e, moving, teams) });
  for (const f of forwards.results) if (!moving.has(f.topic)) items.push({ kind: "forward", topic: f.topic, what: f.target, result: "stops", why: "a topic forwards only to topics of the same account" });
  for (const b of bindings.results) {
    items.push({ kind: "slack", topic: b.topic, what: b.channel, ...(teams.has(b.team_id) ? { result: "moves" }
      : { result: "stops", why: "the new account isn't connected to that Slack workspace; messages from the channel still arrive if the old account keeps access" }) });
  }
  for (const s of sources.results) if (moving.has(s.topic)) items.push({ kind: "source", topic: s.topic, what: s.name || s.provider, result: "moves" });
  for (const t of transforms.results) if (moving.has(t.topic)) items.push({ kind: "transform", topic: t.topic, what: "transform", result: "stops", why: "approve it again from the new account" });
  for (const [name, policy] of topics) {
    const target = policy.dead_letter;
    if (target && topics.has(target) && moving.has(name) !== moving.has(target)) items.push({ kind: "dead_letter", topic: name, what: target, result: "stops", why: "a topic's dead letters go only to a topic of the same account" });
  }
  if (spec.join) items.push(...(await joinItems(env, from, to, spec)));
  // Each topic writes about 12 rows, everything else one or two; `record_change` pays for six.
  const rooms = workspace ? (await roomsOf(env, from, handle!)).length : 0;
  const units = 2 * (spec.topics.length + rooms) + items.length + Math.ceil(((files?.n ?? 0) + (keys?.n ?? 0)) / 6);
  const behind = handle === undefined ? 0 : own.topics.filter((t) => !t.policy.chat && t.name.startsWith(`@${handle}/`) && !moving.has(t.name)).length;
  const payer = spec.dba_account ? from : to;
  return {
    spec, items, blocked, payer, price_usd_micros: actionPriceMicros(PRICES, "record_change", await accountTier(env, payer), units),
    notes: [...(behind ? [`${behind} topic${behind === 1 ? "" : "s"} under @${handle}/ stay${behind === 1 ? "s" : ""} with this account`] : []),
      ...(spec.dba_account && !spec.join ? ["afterwards nothing pays for what stays with this account, until you link another devicebasedauth.org account"] : [])],
    hash: await sha256Hex(JSON.stringify(["move-1", from, to, spec, items])),
  };
}

/** What keeps the two accounts from moving this now. */
export async function whyNot(env: Env, from: string, to: string, spec: MoveSpec): Promise<string[]> {
  const list = JSON.stringify(spec.topics), out: string[] = [];
  for (const [id, whose] of [[from, "the account that has the topics"], [to, "the account that gets them"]] as const) {
    const [acct, flags] = await Promise.all([getAccount(env, id), accountQueries.frozenSince(env.DB).bind(id).first<{ frozen_since: number | null }>()]);
    if (acct?.merged_into) out.push(`${whose} is closed`);
    if (acct?.paused) out.push(`${whose} is paused`);
    if (flags?.frozen_since && !(id === to && spec.dba_account)) out.push(`${whose} is frozen until it has money again`);
  }
  if (spec.handle !== undefined && heldHandles(await getAccount(env, to)).length > MAX_OTHER_HANDLES) out.push(`the account that gets them already has ${MAX_OTHER_HANDLES} handles besides its own`);
  if (spec.join) out.push(...(await whyNotJoin(env, from, to)));
  if (spec.dba_account) {
    const [theirs, mine, signin] = await Promise.all([linkOf(env, from), linkOf(env, to), signinQueries.forAccount(env.DB).bind(from).first()]);
    if (theirs !== spec.dba_account) out.push("the devicebasedauth.org account was unlinked or replaced");
    if (mine) out.push("both accounts have a devicebasedauth.org account, so its money is transferred in tally instead; see Billing");
    if (!signin && !spec.join) out.push("it is the only way to sign in to the account that has it; add a Google or GitHub sign-in there first, under Devices");
  }
  const call = await sessionQueries.openOnTopics(env.DB).bind(list).first<{ topic: string }>();
  if (call) out.push(`${call.topic} has a guarded call open`);
  const sale = await topicNameQueries.beingBought(env.DB).bind(list).first<{ name: string }>();
  if (sale) out.push(`someone is buying the name ${sale.name}`);
  return out;
}

/** What only the account that receives should know: destinations it already has, and numbers it can't reach yet. */
export async function receiverNotes(env: Env, from: string, to: string, spec: MoveSpec): Promise<string[]> {
  const moving = new Set(spec.topics), teams = await slackTeams(env, to);
  const { results } = await endpointQueries.onTopics(env.DB).bind(JSON.stringify(spec.topics), from).all<MovingEndpoint>();
  const own = (await endpointQueries.listForAccount(env.DB).bind(to).all<EndpointRecord>()).results.filter((e) => !e.owner_device);
  const opted = optedCountries((await accountQueries.telephonyCountries(env.DB).bind(to).first<{ telephony_countries: string | null }>())?.telephony_countries);
  const notes = new Set<string>();
  for (const e of results) {
    if (endpointFate(e, moving, teams).result === "stops") continue;
    if (own.some((o) => o.kind === e.kind && o.address === e.address)) notes.add(`you already have ${e.kind} ${publicEndpoint(e).address}: yours is used, with your settings`);
    const country = e.kind === "sms" || e.kind === "voice" || e.kind === "whatsapp" ? phoneCountry(e.address) : null;
    if (country && country !== "US" && !opted.includes(country)) notes.add(`turn on calls and texts to ${INTL_COUNTRIES[country]?.name ?? country} for ${publicEndpoint(e).address} to receive them`);
  }
  return [...notes];
}
