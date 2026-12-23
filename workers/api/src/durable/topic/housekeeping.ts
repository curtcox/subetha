// TopicDO operations on its alarm: expiry, leases, and the chat archive and search index
// (spec/chat.md §10).
import { actionPriceMicros, rentNanos } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { ackSearch, pendingSearch, queueSearchDel, reindexChatSearch, SEARCH_INDEX_VERSION, searchBatch } from "../topic-search.ts";
import { searchStub } from "../search.ts";
import { layersOf, operatorPolicy, verdict } from "../../chat/policy.ts";
import type { LayerPolicy } from "@subetha/sdk/chat";
import type { TopicDO } from "../topic.ts";
import { ARCHIVE_RENT_BATCH_NANOS, ALARM_MS } from "./model.ts";
import * as config from "./config.ts";
import * as deadletters from "./deadletters.ts";
import * as money from "./money.ts";
import * as rent from "./rent.ts";
import { expireReports } from "./reports.ts";

export async function alarm(tdo: TopicDO) {
  const now = Date.now();
  tdo.sql.exec("DELETE FROM messages WHERE expires < ?", Math.floor(now / 1000));
  tdo.sql.exec("DELETE FROM traces WHERE expires < ?", Math.floor(now / 1000));
  tdo.sql.exec("DELETE FROM idem WHERE created < ?", now - 86_400_000);
  tdo.sql.exec("DELETE FROM sent WHERE at < ?", now - 7 * 86_400_000);
  if (tdo.meta?.policy.chat) await chatHousekeeping(tdo, Math.floor(now / 1000));
  await deadletters.flushSuppressed(tdo, now);
  const rentDue = await rent.billRent(tdo, now);
  await money.returnLeases(tdo, false);
  // Every minute while there is a lease to return; otherwise only when connections owe enough rent
  // to bill or something stored expires, so a quiet topic doesn't cost rows every minute.
  let next = tdo.leases.length > 0 ? Math.min(now + ALARM_MS, rentDue) : rentDue;
  const expiry = tdo.sql.exec<{ t: number | null }>(`SELECT MIN(t) AS t FROM (SELECT MIN(expires) * 1000 AS t FROM messages
    UNION ALL SELECT MIN(expires) * 1000 FROM traces UNION ALL SELECT MIN(created) + 86400000 FROM idem)`).one().t;
  const reportsDue = expireReports(tdo, now);
  if (reportsDue !== null) next = Math.min(next, Math.max(now + ALARM_MS, reportsDue + 1000));
  if (expiry !== null) next = Math.min(next, Math.max(now + ALARM_MS, expiry + 1000));
  if (tdo.meta?.policy.chat) {
    const due = tdo.sql.exec<{ t: number | null }>("SELECT MIN(expires) AS t FROM chat_messages").one().t;
    if (due !== null) next = Math.min(next, Math.max(now + ALARM_MS, due * 1000 + 1000));
    if (pendingSearch(tdo.sql) || reindexDue(tdo) || tdo.sql.exec("SELECT 1 FROM chat_archive_segments WHERE dirty = 1 LIMIT 1").toArray().length) next = Math.min(next, now + ALARM_MS);
    if (tdo.archive.has()) {
      const daily = rentNanos(PRICES, "chat_archive_mb_day", Math.max(tdo.archive.bytes(), 4096) / 1_048_576, config.tier(tdo));
      const days = tdo.kv.get<boolean>("archive_unpaid") ? 1 : Math.max(1, Math.min(30, Math.ceil(ARCHIVE_RENT_BATCH_NANOS / Math.max(1, daily))));
      next = Math.min(next, now + days * 86_400_000);
    }
  }
  const suppressedDue = deadletters.suppressedDue(tdo);
  if (suppressedDue !== Infinity) next = Math.min(next, Math.max(now + 1000, suppressedDue));
  if (next !== Infinity) await tdo.ctx.storage.setAlarm(next);
}

/** Whether `id` (a mechanism) applies to this room for a message denying `deny`. */
export function roomAllows(tdo: TopicDO, id: string, operator: LayerPolicy, deny?: readonly string[]): boolean {
  const a = tdo.chatAccess;
  if (!a || (a.kind !== "channel" && a.kind !== "dm")) return false;
  return verdict(id, layersOf(operator, a.policy, deny), a.policy, null).ok;
}

/** Sends queued index changes to the workspace's SearchDO; each message new to the index is charged to the owner. */
export async function flushSearch(tdo: TopicDO): Promise<void> {
  const ws = tdo.meta?.policy.chat?.workspace;
  if (!ws || tdo.searchFlushing) return;
  tdo.searchFlushing = true;
  try {
    for (let i = 0; i < 20; i++) {
      const b = searchBatch(tdo.sql);
      if (!b) break;
      const r = await searchStub(tdo.env, ws).index(tdo.meta!.owner, b.ops);
      if (!r.ok) throw new Error(JSON.stringify((r as { error?: unknown }).error));
      ackSearch(tdo.sql, b.last);
      // Only messages new to the index are charged: edits and re-index refreshes aren't.
      if (r.value.added) await money.spendOwner(tdo, r.value.added * actionPriceMicros(PRICES, "chat_search_index", config.tier(tdo)));
    }
  } catch (e) {
    console.error("chat search flush", tdo.meta?.name, e);
  } finally {
    tdo.searchFlushing = false;
  }
}

/** The version of what this room has sent the index: 0 never, 1 before mentions and file kinds. */
function searchIndexVersion(tdo: TopicDO): number {
  return tdo.kv.get<number>("search_index_version") ?? (tdo.kv.get<boolean>("search_backfilled") ? 1 : 0);
}

function reindexDue(tdo: TopicDO): boolean {
  const a = tdo.chatAccess;
  return !!a && (a.kind === "channel" || a.kind === "dm") && searchIndexVersion(tdo) < SEARCH_INDEX_VERSION;
}

/**
 * The alarm's chat work: bring the room's index up to date, move messages past retention into
 * the archive (or drop them where history_archive is off), rewrite segments with deleted
 * messages, charge the archive's rent, and send queued index changes.
 */
async function chatHousekeeping(tdo: TopicDO, nowSec: number) {
  const a = tdo.chatAccess;
  const room = a && (a.kind === "channel" || a.kind === "dm");
  const operator = room ? await operatorPolicy(tdo.env) : {};
  const topic = tdo.meta?.name;
  if (room && topic) await reindexChatSearch({
    storage: tdo.ctx.storage, topic, room: a!.room, version: searchIndexVersion(tdo),
    canIndex: (deny) => roomAllows(tdo, "search", operator, deny), archive: () => tdo.archive,
    read: (key) => tdo.kv.get(key), write: (key, value) => tdo.kv.put(key, value),
  }).catch((e) => console.error("chat search reindex", tdo.meta?.name, e));
  // Rent first: an unpaid archive takes nothing new (messages stay hot until it's paid).
  // Batch small archive rent to ARCHIVE_RENT_BATCH_NANOS (50 µ$) so billing never writes more rows than it bills.
  if (tdo.archive.has()) {
    const last = tdo.kv.get<number>("archive_rent_at");
    if (last === null) {
      tdo.kv.put("archive_rent_at", nowSec);
    } else {
      const days = Math.max(0, nowSec - last) / 86400;
      const nanos = days > 0 ? rentNanos(PRICES, "chat_archive_mb_day", (tdo.archive.bytes() / 1_048_576) * days, config.tier(tdo)) : 0;
      const unpaid = !!tdo.kv.get<boolean>("archive_unpaid");
      if (nanos >= ARCHIVE_RENT_BATCH_NANOS || (unpaid && days >= 1)) {
        const paid = nanos > 0 ? await money.spendOwner(tdo, 0, nanos, undefined, 0, true) : "ok";
        const nowUnpaid = paid !== "ok";
        if (nowUnpaid !== unpaid) tdo.kv.put("archive_unpaid", nowUnpaid);
        if (!nowUnpaid) tdo.kv.put("archive_rent_at", nowSec);
      }
    }
  } else if (tdo.kv.get<number>("archive_rent_at") !== null) {
    tdo.sql.exec("DELETE FROM kv WHERE k = 'archive_rent_at'");
  }
  if (!tdo.kv.get<boolean>("archive_unpaid")) {
    for (let i = 0; i < 5; i++) {
      const r = await tdo.archive.archiveDue({
        now: nowSec, db: tdo.env.DB, storage: tdo.ctx.storage,
        archivable: (row) => !!room && roomAllows(tdo, "history_archive", operator, (JSON.parse(row.body ?? "{}") as { deny?: string[] }).deny),
        nextSeg: () => { const n = (tdo.kv.get<number>("archive_seg") ?? 0) + 1; tdo.kv.put("archive_seg", n); return n; },
      });
      if (r.dropped.length && room) tdo.ctx.storage.transactionSync(() => { for (const id of r.dropped) queueSearchDel(tdo.sql, id); });
      if (!r.more) break;
    }
  }
  await tdo.archive.purgeDeleted(tdo.ctx.storage).catch((e) => console.error("chat archive purge", e));
  if (pendingSearch(tdo.sql)) await flushSearch(tdo);
}

/** Test/ops hook: run the chat housekeeping as if it were `nowSec`. */
export async function chatHousekeepingAt(tdo: TopicDO, nowSec: number): Promise<void> {
  await chatHousekeeping(tdo, nowSec);
}

/** Test/ops hook: return all leases now. */
export async function flushLeases(tdo: TopicDO): Promise<void> {
  await money.returnLeases(tdo, true);
}
