// TopicDO operation: the topic changes hands and keeps everything in it (ACCOUNT_MOVE_PLAN.md §3).
import type { Transport } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import type { Caller, TopicPolicy } from "../../types.ts";
import type { TopicDO } from "../topic.ts";
import type { WsAttachment } from "./model.ts";
import * as money from "./money.ts";
import { managedBy } from "./profile.ts";
import * as rent from "./rent.ts";

/** How long to wait for the publishes under way, which are billed to the owner they started with. */
const DRAIN_MS = 5_000;

export interface OwnerChange {
  from: string;
  to: string;
  /** Whether the old owner may go on publishing to it and reading it. */
  keepAccess: boolean;
  tier: string;
  transports: { allow: Transport[] | null; deny: Transport[] | null };
  paused: boolean;
}

/** Runs one publish, after any change of owner under way. */
export async function whileOwned<T>(tdo: TopicDO, fn: () => Promise<T>): Promise<T> {
  while (tdo.handingOver) await tdo.handingOver;
  tdo.publishing++;
  try { return await fn(); } finally { tdo.publishing--; }
}

/**
 * Gives the topic to `to`. The old owner pays for everything up to here and gets back what the
 * topic had set aside. Repeating it changes no owner, and applies the new owner's settings again.
 * Returns the topic's policy, or null when there is no such topic (any more).
 */
export function changeOwner(tdo: TopicDO, change: OwnerChange): Promise<RpcResult<TopicPolicy | null>> {
  return asResult(async () => {
    if (!tdo.meta) return null;
    if (tdo.meta.owner !== change.from && tdo.meta.owner !== change.to) throw rpcError("conflict", `${tdo.meta.name} belongs to another account`);
    if (tdo.meta.owner === change.from) await handOver(tdo, change);
    applyOwnerSettings(tdo, change);
    closeLostStreams(tdo);
    return tdo.meta?.policy ?? null;
  });
}

async function handOver(tdo: TopicDO, change: OwnerChange): Promise<void> {
  while (tdo.handingOver) await tdo.handingOver;
  let done!: () => void;
  tdo.handingOver = new Promise((resolve) => { done = resolve; });
  try {
    const until = Date.now() + DRAIN_MS;
    while (tdo.publishing > 0) {
      if (Date.now() > until) throw rpcError("conflict", "the topic is busy; try again");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Reads aren't held back, so one may open a lease after the others went back: look again.
    for (let attempt = 0; attempt < 3; attempt++) {
      await rent.billRent(tdo, Date.now(), true);
      await money.returnLeases(tdo, true);
      if (await money.withMoney(tdo, async () => takeOver(tdo, change))) return;
    }
    throw rpcError("conflict", "the topic's credit couldn't be returned to its owner; try again");
  } finally {
    tdo.handingOver = null;
    done();
  }
}

/** The change itself, with no await, once nothing of the old owner's money is held here. */
function takeOver(tdo: TopicDO, change: OwnerChange): boolean {
  if (!tdo.meta || tdo.leases.length) return false;
  const { policy } = tdo.meta;
  const and = (list: string[] | undefined) => [...new Set([...(list ?? []), change.from])];
  tdo.meta = {
    ...tdo.meta, owner: change.to,
    policy: change.keepAccess && !managedBy(policy) ? { ...policy, allowed_publishers: and(policy.allowed_publishers), allowed_readers: and(policy.allowed_readers) } : policy,
  };
  tdo.kv.put("meta", tdo.meta);
  tdo.nanoDebt = 0; // less than a micro-dollar, or what the old owner couldn't pay
  tdo.persistMoney();
  // A transform runs on the old owner's devicebasedauth.org account.
  tdo.transform = null;
  tdo.sql.exec("DELETE FROM kv WHERE k = 'transform'");
  return true;
}

function applyOwnerSettings(tdo: TopicDO, change: OwnerChange): void {
  if (!tdo.meta) return;
  tdo.meta = { ...tdo.meta, tier: change.tier };
  tdo.kv.put("meta", tdo.meta);
  tdo.accountTransports = change.transports;
  tdo.kv.put("account_transports", change.transports);
  tdo.accountPaused = change.paused;
  tdo.kv.put("account_paused", change.paused);
}

function closeLostStreams(tdo: TopicDO): void {
  for (const ws of tdo.ctx.getWebSockets()) {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    const caller: Caller = { accountId: a?.account ?? null, tokenId: a?.tokenId ?? null, deviceId: a?.deviceId ?? null, caps: { daily: null, total: null }, transports: null };
    if (tdo.canRead(caller)) continue;
    try { ws.close(4403, "the topic moved to another account"); } catch { /* closed */ }
  }
}
