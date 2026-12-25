// Moving topics from one account to another of the same person (ACCOUNT_MOVE_PLAN.md). Names never
// change, only the owner does. The account that has the topics offers them, the one that gets them
// accepts, and each signs in again to do it (account-confirm.ts).
//
// The move's row and its items alone say how to finish it: whoever reads a move that was interrupted,
// or the nightly job, goes on with the topics that are left. Every step can be repeated.
import type { Hono } from "hono";
import { ulid } from "@subetha/sdk/protocol";
import { confirmationQueries, requireConfirmation } from "./account-confirm.ts";
import { accountNamed, endpointFate, planMove, readSpec, receiverNotes, slackTeams, whyNot, type MovePlan, type MovingBinding, type MovingEndpoint } from "./account-move-plan.ts";
import { finishHandle, moveHandle } from "./account-move-handle.ts";
import { linkOf, moveMoney } from "./account-move-money.ts";
import { handleItem, moneyItem, moveQueries, refuseMoving, type MoveRow, type MoveSpec } from "./account-move-queries.ts";
import { accountTier, accountTransportsOf, audit, getAccount, meHandle } from "./accounts.ts";
import { actorOf, callerOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { syncTopicSubscriptions, type EndpointRecord } from "./endpoint-model.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { ApiError, unwrap } from "./errors.ts";
import { fileQueries } from "./file-queries.ts";
import type { PrincipalFn, Vars } from "./http.ts";
import { ingestSourceQueries } from "./ingest.ts";
import { topicKeyQueries } from "./keys.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { topicNameQueries } from "./names.ts";
import { slackQueries } from "./slack-routes.ts";
import { topupUrl } from "./tally.ts";
import { topicQueries } from "./topic-queries.ts";
import { handOverTransform } from "./transforms.ts";
import type { Env, Principal } from "./types.ts";

const OFFER_TTL_MS = 3_600_000;
const MAX_OPEN_OFFERS = 5;
/** Topics moved by one request; the page asks again until none are left. */
const BATCH = 10;
/** A request that hasn't finished its topic by now never will. */
const CLAIM_MS = 2 * 60_000;
/** Both accounts see a finished move this long. */
const KEEP_MS = 30 * 86_400_000;

const chargeRef = (move: MoveRow) => ledgerRef("move", move.id, move.accepted_at);
const specOf = (move: MoveRow) => JSON.parse(move.spec) as MoveSpec;
const lockedBy = (spec: MoveSpec) => [...(spec.handle === undefined ? [] : [handleItem(spec.handle)]), ...(spec.dba_account ? [moneyItem(spec.dba_account)] : []), ...spec.topics];
/** Who pays for a move: with the money goes the account that could. */
const payerOfMove = (move: MoveRow) => (specOf(move).dba_account ? move.from_account : move.to_account);

/** Moves one topic: its Durable Object first, which settles what the old owner owes, then the rows. */
async function moveTopic(env: Env, move: MoveRow, spec: MoveSpec, topic: string): Promise<void> {
  const { from_account: from, to_account: to } = move, db = env.DB;
  const handOver = async () => {
    const acct = await getAccount(env, to);
    return unwrap(await topicStub(env, topic).changeOwner({ from, to, keepAccess: spec.keep_access, tier: await accountTier(env, to), transports: accountTransportsOf(acct), paused: !!acct?.paused }));
  };
  const policy = await handOver();
  if (policy?.chat) {
    // A room of a workspace that moves. What members attached to their own inboxes stays theirs.
    await env.DB.batch([topicQueries.changeOwner(db).bind(topic, from, to, JSON.stringify(policy)), fileQueries.changeOwner(db).bind(topic, from, to)]);
    await handOver();
    return;
  }
  await handOverTransform(env, topic, from, to);

  const moving = new Set(spec.topics), one = JSON.stringify([topic]), now = Date.now();
  const teams = await slackTeams(env, to);
  const endpoints = (await endpointQueries.onTopics(db).bind(one, from).all<MovingEndpoint>()).results;
  const forwards = (await endpointQueries.forwardsInto(db).bind(one, from).all<{ subscription_id: string; topic: string }>()).results.filter((f) => !moving.has(f.topic));
  const bindings = (await slackQueries.bindingsOnTopics(db).bind(one, from).all<MovingBinding>()).results;
  const rows = [
    ...(policy ? [topicQueries.changeOwner(db).bind(topic, from, to, JSON.stringify(policy))] : []),
    topicNameQueries.changeOwner(db).bind(topic, from, to),
    fileQueries.changeOwner(db).bind(topic, from, to),
    topicKeyQueries.changeAccount(db).bind(topic, from, to),
    ingestSourceQueries.changeAccount(db).bind(topic, from, to),
    ...forwards.map((f) => endpointQueries.pauseSubscription(db).bind(f.subscription_id)),
  ];
  const nowAt = new Map<string, string>(); // where each endpoint that goes along is now
  for (const e of endpoints) {
    const { result } = endpointFate(e, moving, teams);
    if (result === "stops") { rows.push(endpointQueries.pauseSubscription(db).bind(e.subscription_id)); continue; }
    let id = nowAt.get(e.id);
    if (!id) {
      const theirs = await endpointQueries.standaloneDestination(db).bind(to, e.kind, e.address).first<EndpointRecord>();
      id = theirs?.id ?? (result === "moves" ? e.id : `ep_${ulid()}`);
      if (theirs && !theirs.verified_at) rows.push(endpointQueries.updateVerifiedAt(db).bind(now, id));
      if (!theirs) rows.push(result === "moves" ? endpointQueries.changeAccount(db).bind(id, from, to) : endpointQueries.copyToAccount(db).bind(e.id, id, to, now));
      nowAt.set(e.id, id);
    }
    if (id !== e.id) rows.push(endpointQueries.repointSubscription(db).bind(e.subscription_id, id));
  }
  for (const b of bindings) if (teams.has(b.team_id)) rows.push(slackQueries.moveBinding(db).bind(b.team_id, b.channel, from, to, nowAt.get(b.endpoint_id ?? "") ?? b.endpoint_id));
  await db.batch(rows);

  if (policy) await syncTopicSubscriptions(env, topic);
  for (const t of new Set(forwards.map((f) => f.topic))) await syncTopicSubscriptions(env, t);
  // The new owner's settings may have changed before the topic was listed as theirs.
  await handOver();
}

/** Goes on with an accepted move, for up to `limit` topics. */
async function advance(env: Env, move: MoveRow, limit: number): Promise<MoveRow> {
  if (move.state === "paying") {
    if ((move.accepted_at ?? 0) > Date.now() - CLAIM_MS) return move;
    await settlePayment(env, move);
    move = (await reread(env, move.id)) ?? move;
  }
  if (move.state !== "running") return move;
  const spec = specOf(move), stale = Date.now() - CLAIM_MS, sides = { id: move.id, from: move.from_account, to: move.to_account };
  const failed = new Set<string>();
  // One at a time, as moving a handle adds its workspace's rooms.
  for (let n = 0; n < limit; n++) {
    const waiting = (await moveQueries.waiting(env.DB).bind(move.id, stale, failed.size + 1).all<{ topic: string }>()).results.find((r) => !failed.has(r.topic));
    if (!waiting) break;
    const { topic } = waiting, claimed = await moveQueries.claim(env.DB).bind(Date.now(), topic, move.id, stale).run();
    if (!claimed.meta.changes) continue; // another request has it
    try {
      if (spec.handle !== undefined && topic === handleItem(spec.handle)) await moveHandle(env, sides, spec.handle);
      else if (spec.dba_account && topic === moneyItem(spec.dba_account)) {
        if (spec.handle !== undefined && (await finishHandle(env, sides, spec.handle))) throw new Error("a chat room was made meanwhile; it goes first");
        await moveMoney(env, sides, spec.dba_account);
      } else await moveTopic(env, move, spec, topic);
      await moveQueries.itemDone(env.DB).bind(topic, move.id).run();
    } catch (e) {
      // It is tried again by the next request; the others don't wait for it.
      console.error("moving a topic between accounts", move.id, e);
      await moveQueries.release(env.DB).bind(topic, move.id).run();
      failed.add(topic);
    }
  }
  const left = (await moveQueries.left(env.DB).bind(move.id).first<{ n: number }>())?.n ?? 0;
  if (left || (spec.handle !== undefined && (await finishHandle(env, sides, spec.handle)))) return move;
  const finished = await moveQueries.finish(env.DB).bind(move.id, Date.now()).run();
  if (finished.meta.changes) {
    const detail = { move: move.id, from: move.from_account, to: move.to_account, topics: spec.topics.length, names: spec.topics.slice(0, 50), ...(spec.handle === undefined ? {} : { handle: spec.handle }), ...(spec.dba_account ? { dba_account: spec.dba_account } : {}), keep_access: spec.keep_access };
    await audit(env, move.from_account, "system", "account.moved_out", detail);
    await audit(env, move.to_account, "system", "account.moved_in", detail);
  }
  return (await reread(env, move.id)) ?? move;
}

const reread = (env: Env, id: string) => moveQueries.byId(env.DB).bind(id).first<MoveRow>();

/** One of the accounts pays, once: the charge says whether an interrupted move goes on. */
async function settlePayment(env: Env, move: MoveRow): Promise<boolean> {
  if (await accountStub(env, payerOfMove(move)).hasCharge(chargeRef(move))) {
    await moveQueries.start(env.DB).bind(move.id).run();
    return true;
  }
  await env.DB.batch([moveQueries.reopen(env.DB).bind(move.id), moveQueries.unlock(env.DB).bind(move.id)]);
  return false;
}

async function pay(env: Env, p: Principal, move: MoveRow): Promise<void> {
  const caller = callerOf(p), price = move.price_micros ?? 0, payer = payerOfMove(move), own = payer === move.to_account;
  // The caller's caps are its own account's; the other one agreed to this price when it offered.
  const r = await accountStub(env, payer).charge(price, chargeRef(move), own ? caller.tokenId : null, own ? { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total } : {}, true, "sku=record_change");
  if (await settlePayment(env, move)) return;
  if (!r.ok && r.code === "insufficient_balance") throw new ApiError("insufficient_balance", "balance too low for this move", { shortfall_usd_micros: r.shortfall, required_microdollars: price });
  throw new ApiError("spend_cap_exceeded", `spend cap reached${r.ok ? "" : `: ${r.cap}`}`);
}

/** Nightly: goes on with moves nobody came back to, and forgets old ones. */
export async function settleMoves(env: Env, now = Date.now()): Promise<void> {
  const { results } = await moveQueries.unfinished(env.DB).all<MoveRow>();
  for (const move of results) await advance(env, move, 50).catch((e) => console.error("settle move", move.id, e));
  await moveQueries.deleteOld(env.DB).bind(now - KEEP_MS).run();
  await confirmationQueries.deleteBefore(env.DB).bind(now).run();
}

async function party(env: Env, id: string) {
  return { id, handle: meHandle(await getAccount(env, id)) };
}

const expired = (move: MoveRow) => move.state === "offered" && move.expires_at < Date.now();

async function summary(env: Env, move: MoveRow, viewer: string) {
  const spec = specOf(move);
  const left = move.state === "running" || move.state === "paying" ? (await moveQueries.left(env.DB).bind(move.id).first<{ n: number }>())?.n ?? 0 : 0;
  return {
    id: move.id, state: expired(move) ? "expired" : move.state === "paying" ? "running" : move.state, direction: move.from_account === viewer ? "out" : "in",
    from: await party(env, move.from_account), to: await party(env, move.to_account), keep_access: spec.keep_access, handle: spec.handle ?? null, money: !!spec.dba_account,
    topic_count: spec.topics.length, topics_left: left, created_at: move.created_at, expires_at: move.expires_at, accepted_at: move.accepted_at, done_at: move.done_at,
  };
}

const planView = (plan: MovePlan) => ({ topics: plan.spec.topics, keep_access: plan.spec.keep_access, handle: plan.spec.handle ?? null, money: !!plan.spec.dba_account, changes: plan.items, price_usd_micros: plan.price_usd_micros, paid_by: plan.payer, plan_hash: plan.hash, blocked: plan.blocked });

export function registerAccountMoveRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const ownMove = async (env: Env, id: string, account: string) => {
    const move = await moveQueries.forAccount(env.DB).bind(id, account).first<MoveRow>();
    if (!move) throw new ApiError("not_found", "no such move");
    return move;
  };

  /** Offers topics to another account, or with ?dry_run=1 says what that would change. */
  app.post("/v1/account/moves", async (c) => {
    const p = await principal(c), from = requireAdmin(p), { env } = c;
    const body = (await c.req.json().catch(() => ({}))) as { to?: unknown; topics?: unknown; handle?: unknown; money?: unknown; keep_access?: unknown; plan_hash?: unknown; confirmation?: unknown };
    const to = await accountNamed(env, body.to);
    if (to === from) throw new ApiError("bad_request", "that is this account");
    const spec = await readSpec(env, from, body);
    const plan = await planMove(env, from, to, spec);
    if (c.req.query("dry_run") === "1") return c.json({ dry_run: true, from: await party(env, from), to: await party(env, to), ...planView(plan), notes: plan.notes });
    if (body.plan_hash !== plan.hash) throw new ApiError("conflict", "what would change isn't what plan_hash says; look at the dry run again", { plan_hash: plan.hash });
    if (plan.blocked.length) throw new ApiError("conflict", plan.blocked.join("; "));
    await refuseMoving(env, ...lockedBy(spec));
    const open = await moveQueries.openOffers(env.DB).bind(from, Date.now()).first<{ n: number }>();
    if ((open?.n ?? 0) >= MAX_OPEN_OFFERS) throw new ApiError("rate_limited", "too many moves offered; cancel one first");
    await requireConfirmation(env, from, plan.hash, body.confirmation);
    const id = `mov_${ulid()}`, now = Date.now();
    await moveQueries.insert(env.DB).bind(id, from, to, JSON.stringify(spec), plan.hash, now, now + OFFER_TTL_MS).run();
    await audit(env, from, actorOf(p), "account.move_offer", { move: id, to, topics: spec.topics.length });
    return c.json(await summary(env, (await reread(env, id))!, from), 201);
  });

  /** Before the person transfers money in tally: settles what this account used, and gives back the rest. */
  app.post("/v1/account/release-money", async (c) => {
    const id = requireAdmin(await principal(c)), dbaAccount = await linkOf(c.env, id);
    if (!dbaAccount) throw new ApiError("conflict", "this account has no devicebasedauth.org account, so it has no money to move");
    const { settled, reserved } = await accountStub(c.env, id).releaseMoney();
    return c.json({ settled, reserved_usd_micros: reserved, dba_account: dbaAccount, topup_url: topupUrl(c.env) });
  });

  app.get("/v1/account/moves", async (c) => {
    const account = requireAdmin(await principal(c));
    const { results } = await moveQueries.listForAccount(c.env.DB).bind(account).all<MoveRow>();
    return c.json({ moves: await Promise.all(results.filter((m) => !(expired(m) || m.state === "cancelled")).map((m) => summary(c.env, m, account))) });
  });

  /** One move. Reading one that is under way goes on with it. */
  app.get("/v1/account/moves/:id", async (c) => {
    const account = requireAdmin(await principal(c));
    const move = await advance(c.env, await ownMove(c.env, c.req.param("id"), account), BATCH);
    const view = await summary(c.env, move, account);
    if (view.state !== "offered") return c.json({ ...view, topics: specOf(move).topics });
    const plan = await planMove(c.env, move.from_account, move.to_account, specOf(move));
    return c.json({ ...view, ...planView(plan), changed: plan.hash !== move.plan_hash, ...(view.direction === "in" ? { notes: await receiverNotes(c.env, move.from_account, move.to_account, specOf(move)) } : { notes: plan.notes }) });
  });

  app.post("/v1/account/moves/:id/accept", async (c) => {
    const p = await principal(c), to = requireAdmin(p), { env } = c;
    const move = await ownMove(env, c.req.param("id"), to);
    if (move.to_account !== to) throw new ApiError("forbidden", "the other account accepts this move");
    if (move.state !== "offered" || expired(move)) throw new ApiError("conflict", "this move was already accepted, cancelled or has expired");
    const body = (await c.req.json().catch(() => ({}))) as { plan_hash?: unknown; confirmation?: unknown };
    const spec = specOf(move), plan = await planMove(env, move.from_account, to, spec);
    if (plan.hash !== move.plan_hash || body.plan_hash !== plan.hash) throw new ApiError("conflict", "something changed since this move was offered; offer it again from the other account");
    if (plan.blocked.length) throw new ApiError("conflict", plan.blocked.join("; "));
    await requireConfirmation(env, to, plan.hash, body.confirmation);
    try {
      const [, accepted] = await env.DB.batch([
        moveQueries.lock(env.DB).bind(move.id, JSON.stringify(lockedBy(spec))),
        moveQueries.accept(env.DB).bind(move.id, Date.now(), plan.price_usd_micros),
      ]);
      if (!accepted!.meta.changes) throw new ApiError("conflict", "this move was already accepted or cancelled");
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new ApiError("conflict", "one of these topics is already moving; wait for that move first");
      throw e;
    }
    const locked = (await reread(env, move.id))!;
    // A purchase or a call that began before the locks were there; anything later sees them.
    const late = await whyNot(env, move.from_account, to, spec);
    if (late.length) { await settlePayment(env, locked); throw new ApiError("conflict", late.join("; ")); }
    await pay(env, p, locked);
    await audit(env, to, actorOf(p), "account.move_accept", { move: move.id, from: move.from_account, topics: spec.topics.length, price_usd_micros: plan.price_usd_micros });
    return c.json(await summary(env, await advance(env, (await reread(env, move.id))!, BATCH), to));
  });

  app.delete("/v1/account/moves/:id", async (c) => {
    const p = await principal(c), account = requireAdmin(p);
    const move = await ownMove(c.env, c.req.param("id"), account);
    const r = await moveQueries.cancel(c.env.DB).bind(Date.now(), move.id).run();
    if (!r.meta.changes) throw new ApiError("conflict", "only an offer that hasn't been accepted can be cancelled");
    await audit(c.env, account, actorOf(p), "account.move_cancel", { move: move.id });
    return c.json({ cancelled: true });
  });
}
