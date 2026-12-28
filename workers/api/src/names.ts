// Global topic names, `subetha.us/doorbell` (NAMES_PLAN.md, spec §1.2.1): sold once by subetha.us at
// a price deliberately far above cost, and resold between accounts for a fee.
//
// A purchase is three steps that may be interrupted between any two: lock the name's row with the
// purchase's ref, charge the buyer once under that ref, then hand the name over. `settle` finishes
// or undoes a purchase from the row alone, so a retry, the next reader or the nightly cron can.
import type { Hono } from "hono";
import { refuseMoving } from "./account-move-queries.ts";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { isGlobalName, ulid } from "@subetha/sdk/protocol";
import { accountQueries, accountTier, accountTransportsOf, audit, getAccount, isReservedHandle, recordTopic } from "./accounts.ts";
import { actorOf, callerOf, requireAccount, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { meterApiRequest } from "./keys.ts";
import { RESERVED_NAMES } from "./reserved-names.ts";
import { deleteTopic } from "./topic-admin.ts";
import type { Env, Principal, TopicMeta } from "./types.ts";
import { ledgerRef } from "./ledger-refs.ts";
import type { C, PrincipalFn, Vars } from "./http.ts";

/** Whether a global topic name (?1) is owned or was bought by an account other than ?2, so that a handle can't pass for it. */
export const NAME_HELD_ELSEWHERE = `SELECT 1 FROM topic_names WHERE name = ?1
  AND (owner_account_id IS NOT ?2 OR (buyer IS NOT NULL AND buyer IS NOT ?2))`;
export const nameHeldElsewhere = (db: D1Database) => db.prepare(`${NAME_HELD_ELSEWHERE}`);

/** subetha.us keeps this part of a resale. */
const RESALE_FEE = 0.25;
const MIN_ASK_MICROS = 1_000_000;
const MAX_ASK_MICROS = 100_000_000_000;
/** A purchase with no news for this long was interrupted: whoever looks next settles it. */
const STALE_MS = 2 * 60_000;

interface Row {
  name: string; owner_account_id: string | null; bought_at: number | null; paid_micros: number | null; ask_micros: number | null;
  buyer: string | null; purchase_ref: string | null; purchase_micros: number | null; seller: string | null; purchase_at: number | null;
}
export type NameStatus = "available" | "for_sale" | "taken" | "reserved";

/** May accounts sell names to each other here? Off unless the relay sets NAME_RESALE; on at subetha.us (terms §2.1). */
const resaleOn = (env: Env) => env.NAME_RESALE === "on";

const rowOf = (env: Env, name: string) => env.DB.prepare("SELECT * FROM topic_names WHERE name = ?").bind(name).first<Row>();

/** The account that owns a global name, or null. */
export async function nameOwner(env: Env, name: string): Promise<string | null> {
  return (await rowOf(env, name))?.owner_account_id ?? null;
}

/** What subetha.us charges for a name: shorter names cost more. */
async function firstPrice(env: Env, name: string, buyer: string): Promise<number> {
  const sku = name.length >= 6 ? "topic_name" : `topic_name_${name.length}`;
  return actionPriceMicros(PRICES, sku as Parameters<typeof actionPriceMicros>[1], await accountTier(env, buyer));
}

/** Reserved for everyone, or someone else's @handle (so a name can't pass for that person). */
async function reserved(env: Env, name: string, account: string): Promise<boolean> {
  if (RESERVED_NAMES.has(name) || isReservedHandle(name)) return true;
  const holder = await accountQueries.idByHandle(env.DB).bind(name).first<{ id: string }>();
  return !!holder && holder.id !== account;
}

/**
 * Finishes a purchase whose charge went through, or undoes one whose charge didn't. Every step can
 * be repeated. Returns whether the buyer has the name.
 */
async function settle(env: Env, row: Row): Promise<boolean> {
  const { name, buyer, purchase_ref: ref, purchase_micros: price, seller } = row;
  if (!buyer || !ref || price === null) return false;
  if (!(await accountStub(env, buyer).hasCharge(ref))) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM topic_names WHERE name = ? AND purchase_ref = ? AND owner_account_id IS NULL").bind(name, ref),
      env.DB.prepare("UPDATE topic_names SET buyer = NULL, purchase_ref = NULL, purchase_micros = NULL, seller = NULL, purchase_at = NULL WHERE name = ? AND purchase_ref = ?").bind(name, ref),
    ]);
    return false;
  }
  // The owner changes first, so the seller can't recreate the topic by publishing to it.
  const moved = await env.DB.prepare("UPDATE topic_names SET owner_account_id = buyer, ask_micros = NULL WHERE name = ? AND purchase_ref = ?").bind(name, ref).run();
  if (!moved.meta.changes) return (await nameOwner(env, name)) === buyer;
  const meta = await topicStub(env, name).getMeta();
  if (meta && meta.owner !== buyer) await deleteTopic(env, meta.owner, name);
  if (!meta || meta.owner !== buyer) {
    const acct = await getAccount(env, buyer);
    const fresh: TopicMeta & { tier: string } = { name, owner: buyer, policy: {}, created_at: Date.now(), tier: await accountTier(env, buyer) };
    await topicStub(env, name).configure(fresh, accountTransportsOf(acct));
    await recordTopic(env, fresh);
  }
  const fee = seller ? Math.ceil(price * RESALE_FEE) : 0;
  // Keyed by the purchase, so a repeat credits nothing more.
  if (seller) await accountStub(env, seller).creditSale(price - fee, `name-sale:${ref}`, `sold the topic name ${name}`);
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO topic_name_sales (ref, name, seller, buyer, price_micros, fee_micros, at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(ref, name, seller, buyer, price, fee, Date.now()),
    env.DB.prepare("UPDATE topic_names SET bought_at = ?, paid_micros = ?, buyer = NULL, purchase_ref = NULL, purchase_micros = NULL, seller = NULL, purchase_at = NULL WHERE name = ? AND purchase_ref = ?").bind(Date.now(), price, name, ref),
  ]);
  return true;
}

/** The name's row, with an interrupted purchase settled first. */
async function current(env: Env, name: string): Promise<Row | null> {
  const row = await rowOf(env, name);
  if (!row?.purchase_ref || (row.purchase_at ?? 0) > Date.now() - STALE_MS) return row;
  await settle(env, row);
  return rowOf(env, name);
}

/** Nightly: settles purchases nobody came back to. */
export async function settleNames(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM topic_names WHERE purchase_ref IS NOT NULL AND purchase_at < ? LIMIT 100").bind(Date.now() - STALE_MS).all<Row>();
  for (const r of results) await settle(env, r).catch((e) => console.error("settle name", r.name, e));
}

async function view(env: Env, name: string, account: string) {
  const row = await current(env, name);
  const mine = row?.owner_account_id === account;
  let status: NameStatus, price: number | null = null;
  if (row?.owner_account_id) {
    status = !row.purchase_ref && row.ask_micros !== null && resaleOn(env) ? "for_sale" : "taken";
    if (status === "for_sale") price = row.ask_micros;
  } else if (row) status = "taken";
  else if (await reserved(env, name, account)) status = "reserved";
  else { status = "available"; price = await firstPrice(env, name, account); }
  return {
    name, status, ...(price !== null ? { price_usd_micros: price } : {}), yours: mine,
    ...(mine ? { bought_at: row!.bought_at, paid_usd_micros: row!.paid_micros, ask_usd_micros: row!.ask_micros } : {}),
  };
}

async function buy(env: Env, p: Principal, account: string, name: string, max: number) {
  const row = await current(env, name);
  if (row?.owner_account_id === account && !row.purchase_ref) throw new ApiError("conflict", "you already own this name");
  let ref: string, price: number;
  if (row?.purchase_ref) {
    // The buyer's own purchase, interrupted: go on with it, under the same ref (it charges once).
    if (row.buyer !== account) throw new ApiError("conflict", "someone else is buying this name right now");
    ref = row.purchase_ref;
    price = row.purchase_micros!;
    if (price > max) throw new ApiError("conflict", "the price is above max_price_usd_micros", { price_usd_micros: price });
  } else {
    if (row) {
      if (row.ask_micros === null || !resaleOn(env)) throw new ApiError("conflict", "this name is taken and not for sale");
      price = row.ask_micros;
    } else {
      if (await reserved(env, name, account)) throw new ApiError("forbidden", "this name is reserved");
      price = await firstPrice(env, name, account);
    }
    if (price > max) throw new ApiError("conflict", "the price is above max_price_usd_micros", { price_usd_micros: price });
    ref = ledgerRef("topic_name", name, ulid());
    // Only one buyer gets the lock; a resale also needs the same seller and price as just read.
    const lock = row
      ? await env.DB.prepare("UPDATE topic_names SET buyer = ?, purchase_ref = ?, purchase_micros = ?, seller = owner_account_id, purchase_at = ? WHERE name = ? AND purchase_ref IS NULL AND owner_account_id = ? AND ask_micros = ?")
        .bind(account, ref, price, Date.now(), name, row.owner_account_id, price).run()
      : await env.DB.prepare("INSERT OR IGNORE INTO topic_names (name, buyer, purchase_ref, purchase_micros, purchase_at) VALUES (?, ?, ?, ?, ?)").bind(name, account, ref, price, Date.now()).run();
    if (!lock.meta.changes) throw new ApiError("conflict", "someone else bought this name, or its price changed: look again");
    // The locks of a purchase and of a move are taken before either looks for the other.
    try { await refuseMoving(env, name); } catch (e) { await settle(env, (await rowOf(env, name))!); throw e; }
  }
  const caller = callerOf(p);
  const r = await accountStub(env, account).charge(price, ref, caller.tokenId, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total }, true, `topic name ${name}`);
  const locked = await rowOf(env, name);
  if (!r.ok) {
    if (locked?.purchase_ref === ref) await settle(env, locked);
    if (r.code === "insufficient_balance") throw new ApiError("insufficient_balance", "balance too low to buy this name", { shortfall_usd_micros: r.shortfall, required_microdollars: price });
    throw new ApiError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
  }
  const got = locked?.purchase_ref === ref ? await settle(env, locked) : locked?.owner_account_id === account;
  if (!got) {
    // The charge took so long that the purchase was undone meanwhile: give the money back.
    await accountStub(env, account).adjust(price, `name-refund:${ref}`, `refund: topic name ${name} wasn't delivered`);
    throw new ApiError("conflict", "the purchase was interrupted and refunded: try again");
  }
  return price;
}

export function registerNameRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const nameParam = (c: C) => {
    const name = c.req.param("name") ?? "";
    if (!isGlobalName(name)) throw new ApiError("invalid_topic", "a global name is 3-64 characters: a-z, 0-9, - and _, starting and ending with a letter or digit, and not starting with t_");
    return name;
  };

  /** Your names; with `for_sale=1`, the names anyone is selling, cheapest first. */
  app.get("/v1/names", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    await meterApiRequest(c.env, id, p, "names");
    if (c.req.query("for_sale") === "1") {
      const { results } = resaleOn(c.env)
        ? await c.env.DB.prepare("SELECT name, ask_micros FROM topic_names WHERE ask_micros IS NOT NULL AND purchase_ref IS NULL ORDER BY ask_micros, name LIMIT 200").all<{ name: string; ask_micros: number }>()
        : { results: [] };
      return c.json({ names: results.map((r) => ({ name: r.name, status: "for_sale", price_usd_micros: r.ask_micros })) });
    }
    const { results } = await c.env.DB.prepare("SELECT * FROM topic_names WHERE owner_account_id = ? ORDER BY name").bind(id).all<Row>();
    return c.json({ names: results.map((r) => ({ name: r.name, yours: true, status: r.ask_micros !== null && resaleOn(c.env) ? "for_sale" : "taken", bought_at: r.bought_at, paid_usd_micros: r.paid_micros, ask_usd_micros: r.ask_micros })) });
  });

  app.get("/v1/names/:name", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    const name = nameParam(c);
    await meterApiRequest(c.env, id, p, "names");
    return c.json(await view(c.env, name, id));
  });

  /** Buys a name, from subetha.us or its owner, for at most `max_price_usd_micros`. */
  app.post("/v1/names/:name/buy", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const name = nameParam(c);
    const b = (await c.req.json().catch(() => ({}))) as { max_price_usd_micros?: unknown };
    if (!Number.isSafeInteger(b.max_price_usd_micros) || (b.max_price_usd_micros as number) <= 0) throw new ApiError("bad_request", "max_price_usd_micros is required: the most you'll pay (GET /v1/names/{name} gives the price)");
    const paid = await buy(c.env, p, id, name, b.max_price_usd_micros as number);
    await audit(c.env, id, actorOf(p), "topic_name.buy", { name, price_usd_micros: paid });
    return c.json(await view(c.env, name, id), 201);
  });

  /** Puts a name you own up for sale (`ask_usd_micros`), changes its price, or takes it off (`null`). */
  app.patch("/v1/names/:name", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const name = nameParam(c);
    const b = (await c.req.json().catch(() => ({}))) as { ask_usd_micros?: unknown };
    const ask = b.ask_usd_micros;
    if (ask !== null && !(Number.isSafeInteger(ask) && (ask as number) >= MIN_ASK_MICROS && (ask as number) <= MAX_ASK_MICROS)) throw new ApiError("bad_request", `ask_usd_micros must be ${MIN_ASK_MICROS}-${MAX_ASK_MICROS}, or null to stop selling`);
    if (ask !== null && !resaleOn(c.env)) throw new ApiError("forbidden", "selling names to other accounts isn't open on this relay yet");
    await refuseMoving(c.env, name);
    await meterApiRequest(c.env, id, p, "names", "record_change");
    const r = await c.env.DB.prepare("UPDATE topic_names SET ask_micros = ? WHERE name = ? AND owner_account_id = ? AND purchase_ref IS NULL").bind(ask as number | null, name, id).run();
    if (!r.meta.changes) throw new ApiError((await nameOwner(c.env, name)) === id ? "conflict" : "not_found", (await nameOwner(c.env, name)) === id ? "someone is buying this name right now" : "you don't own this name");
    await audit(c.env, id, actorOf(p), "topic_name.ask", { name, ask_usd_micros: ask });
    return c.json(await view(c.env, name, id));
  });
}

/** Queries on topic_names used outside this module. */
export const topicNameQueries = {
  exportForOwner: (db: D1Database) => db.prepare("SELECT name, bought_at, paid_micros, ask_micros FROM topic_names WHERE owner_account_id = ? ORDER BY name"),
  /** A name that moves to another account of its owner is no longer for sale. */
  changeOwner: (db: D1Database) => db.prepare("UPDATE topic_names SET owner_account_id = ?3, ask_micros = NULL WHERE name = ?1 AND owner_account_id = ?2 AND purchase_ref IS NULL"),
  beingBought: (db: D1Database) => db.prepare("SELECT name FROM topic_names WHERE purchase_ref IS NOT NULL AND name IN (SELECT value FROM json_each(?)) LIMIT 1"),
  ownerOf: (db: D1Database) => db.prepare("SELECT owner_account_id FROM topic_names WHERE name = ?"),
};
