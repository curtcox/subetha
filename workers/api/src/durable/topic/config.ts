// TopicDO operations: configuration from the owner and the relay, and the subscriptions it
// fans out to.
import type { Transport } from "@subetha/sdk/protocol";
import { rpcError } from "../../errors.ts";
import { DEST_PRICES_KEY, type DestinationPrices } from "../../delivery/destinations.ts";
import { topicProfiles } from "../../profiles.ts";
import type { QueuedSubscription, TopicMeta, TransformSummary } from "../../types.ts";
import type { TopicDO } from "../topic.ts";
import * as money from "./money.ts";
import { createTables, hasTables, isClosed } from "./profile.ts";
import * as rent from "./rent.ts";
import * as subscribe from "./subscribe.ts";

export async function configure(tdo: TopicDO, meta: TopicMeta, accountTransports?: { allow: Transport[] | null; deny: Transport[] | null }): Promise<void> {
  // Someone read the topic, it changed hands, and now they write it back.
  if (tdo.meta && tdo.meta.owner !== meta.owner) throw rpcError("conflict", `${meta.name} belongs to another account`);
  // Dropping the field of a profile this relay lacks would open the topic.
  if (isClosed(tdo.meta?.policy)) throw rpcError("forbidden", "this relay doesn't have what manages this topic");
  if (tdo.meta?.policy.rate_per_min !== meta.policy.rate_per_min || tdo.meta?.policy.burst !== meta.policy.burst) {
    tdo.rateBucket = null;
  }
  createTables(tdo.sql, meta.policy);
  tdo.meta = meta;
  tdo.kv.put("meta", meta);
  if (accountTransports) {
    tdo.accountTransports = accountTransports;
    tdo.kv.put("account_transports", accountTransports);
  }
  if (meta.policy.paused) subscribe.closeAll(tdo, 4403, "topic paused");
}

/** Tears down a deleted topic (of `owner`, when given): closes live connections, returns credit leases, wipes state. */
export async function destroy(tdo: TopicDO, owner?: string): Promise<void> {
  if (owner !== undefined && tdo.meta && tdo.meta.owner !== owner) throw rpcError("conflict", `${tdo.meta.name} belongs to another account`);
  await rent.billRent(tdo, Date.now(), true);
  subscribe.closeAll(tdo, 4404, "topic deleted");
  await money.returnLeases(tdo, true);
  tdo.meta = null;
  tdo.transform = null;
  tdo.rateBucket = null;
  tdo.nanoDebt = 0;
  for (const p of topicProfiles()) if (hasTables(tdo, p)) await p.destroy?.(tdo);
  tdo.ctx.storage.transactionSync(() => {
    // Every table, also those of a profile this relay no longer has.
    const tables = tdo.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray();
    for (const { name } of tables) if (!/^(?:sqlite|_cf)_/.test(name)) tdo.sql.exec(`DELETE FROM "${name}"`);
  });
  await tdo.ctx.storage.deleteAlarm();
}

export async function setAccountTransports(tdo: TopicDO, allow: Transport[] | null, deny: Transport[] | null): Promise<void> {
  tdo.accountTransports = { allow, deny };
  tdo.kv.put("account_transports", tdo.accountTransports);
}

export async function setAccountPaused(tdo: TopicDO, paused: boolean): Promise<void> {
  tdo.accountPaused = paused;
  tdo.kv.put("account_paused", paused);
  if (paused) {
    subscribe.closeAll(tdo, 4403, "account paused");
    await money.returnLeases(tdo, true);
  }
}

export async function setTier(tdo: TopicDO, tier: string): Promise<void> {
  if (!tdo.meta) return;
  tdo.meta = { ...tdo.meta, tier };
  tdo.kv.put("meta", tdo.meta);
}

/** Turn the topic's model transform on (an approved one, transforms.ts) or off (null). */
export async function setTransform(tdo: TopicDO, transform: TransformSummary | null): Promise<void> {
  tdo.transform = transform;
  if (transform) tdo.kv.put("transform", transform);
  else tdo.sql.exec("DELETE FROM kv WHERE k = 'transform'");
}

export async function getMeta(tdo: TopicDO): Promise<TopicMeta | null> {
  return tdo.meta;
}

/** Aggregate subscriber counts for the topic owner (never reveals identities; PLAN §11). */
export async function subscriberCounts(tdo: TopicDO): Promise<{ live: number; queued: number }> {
  return { live: tdo.ctx.getWebSockets().length, queued: queuedSubs(tdo).length };
}

export async function setSubscriptions(tdo: TopicDO, subs: QueuedSubscription[]): Promise<void> {
  tdo.ctx.storage.transactionSync(() => {
    tdo.sql.exec("DELETE FROM subs");
    for (const s of subs) tdo.sql.exec("INSERT INTO subs (id, json) VALUES (?, ?)", s.id, JSON.stringify(s));
  });
}

export function queuedSubs(tdo: TopicDO): QueuedSubscription[] {
  return tdo.sql.exec<{ json: string }>("SELECT json FROM subs").toArray().map((r) => JSON.parse(r.json));
}

/** Live per-country SMS/voice prices, re-read from KV at most every five minutes. */
export async function destPrices(tdo: TopicDO): Promise<DestinationPrices | null> {
  if (!queuedSubs(tdo).some((s) => s.country)) return null;
  const now = Date.now();
  if (!tdo.destCache || now - tdo.destCache.at > 300_000) {
    tdo.destCache = { at: now, prices: await tdo.env.CACHE.get<DestinationPrices>(DEST_PRICES_KEY, "json") };
  }
  return tdo.destCache.prices;
}

export function tier(tdo: TopicDO): string {
  return (tdo.meta as TopicMeta & { tier?: string })?.tier ?? "standard";
}
