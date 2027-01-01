// A room's work on its topic's alarm: the archive, its rent, and the search index (spec/chat.md §10).
import { actionPriceMicros, rentNanos } from "@subetha/pricing";
import type { LayerPolicy } from "@subetha/sdk/chat";
import { layersOf, operatorPolicy, verdict } from "../../chat/policy.ts";
import { PRICES } from "../../price-table.ts";
import { searchStub } from "../search.ts";
import { ackSearch, pendingSearch, queueSearchDel, reindexChatSearch, SEARCH_INDEX_VERSION, searchBatch } from "../topic-search.ts";
import { tier } from "../topic/config.ts";
import * as money from "../topic/money.ts";
import type { ChatTopicDO } from "./topic.ts";

/** Minimum archive rent (nano-dollars = 50 µ$) accrued before billing (TASKS.md ^rent-billing-ledger-writes). */
export const ARCHIVE_RENT_BATCH_NANOS = 50_000;

/** Whether `id` (a mechanism) applies to this room for a message denying `deny`. */
export function roomAllows(tdo: ChatTopicDO, id: string, operator: LayerPolicy, deny?: readonly string[]): boolean {
  const a = tdo.chatAccess;
  if (!a || (a.kind !== "channel" && a.kind !== "dm")) return false;
  return verdict(id, layersOf(operator, a.policy, deny), a.policy, null).ok;
}

/** Sends queued index changes to the workspace's SearchDO; each message new to the index is charged to the owner. */
export async function flushSearch(tdo: ChatTopicDO): Promise<void> {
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
      if (r.value.added) await money.spendOwner(tdo, r.value.added * actionPriceMicros(PRICES, "chat_search_index", tier(tdo)));
    }
  } catch (e) {
    console.error("chat search flush", tdo.meta?.name, e);
  } finally {
    tdo.searchFlushing = false;
  }
}

/** The version of what this room has sent the index: 0 never, 1 before mentions and file kinds. */
function searchIndexVersion(tdo: ChatTopicDO): number {
  return tdo.kv.get<number>("search_index_version") ?? (tdo.kv.get<boolean>("search_backfilled") ? 1 : 0);
}

function reindexDue(tdo: ChatTopicDO): boolean {
  const a = tdo.chatAccess;
  return !!a && (a.kind === "channel" || a.kind === "dm") && searchIndexVersion(tdo) < SEARCH_INDEX_VERSION;
}

/**
 * The alarm's chat work: bring the room's index up to date, move messages past retention into
 * the archive (or drop them where history_archive is off), rewrite segments with deleted
 * messages, charge the archive's rent, and send queued index changes.
 */
export async function housekeep(tdo: ChatTopicDO, nowSec: number) {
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
      const nanos = days > 0 ? rentNanos(PRICES, "chat_archive_mb_day", (tdo.archive.bytes() / 1_048_576) * days, tier(tdo)) : 0;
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

/** When the alarm should next look at the room (ms), or null with nothing kept. */
export function nextDue(tdo: ChatTopicDO, now: number): number | null {
  if (pendingSearch(tdo.sql) || reindexDue(tdo) || tdo.sql.exec("SELECT 1 FROM chat_archive_segments WHERE dirty = 1 LIMIT 1").toArray().length) return now;
  const expiry = tdo.sql.exec<{ t: number | null }>("SELECT MIN(expires) AS t FROM chat_messages").one().t;
  let next = expiry === null ? Infinity : expiry * 1000 + 1000;
  if (tdo.archive.has()) {
    const daily = rentNanos(PRICES, "chat_archive_mb_day", Math.max(tdo.archive.bytes(), 4096) / 1_048_576, tier(tdo));
    const days = tdo.kv.get<boolean>("archive_unpaid") ? 1 : Math.max(1, Math.min(30, Math.ceil(ARCHIVE_RENT_BATCH_NANOS / Math.max(1, daily))));
    next = Math.min(next, now + days * 86_400_000);
  }
  return next === Infinity ? null : next;
}
