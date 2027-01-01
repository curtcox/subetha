// TopicDO operations on its alarm: expiry, leases, and what its profiles need.
import { topicProfiles } from "../../profiles.ts";
import type { TopicDO } from "../topic.ts";
import { ALARM_MS } from "./model.ts";
import * as deadletters from "./deadletters.ts";
import * as money from "./money.ts";
import { hasTables } from "./profile.ts";
import * as rent from "./rent.ts";

export async function alarm(tdo: TopicDO) {
  const now = Date.now();
  tdo.sql.exec("DELETE FROM messages WHERE expires < ?", Math.floor(now / 1000));
  tdo.sql.exec("DELETE FROM traces WHERE expires < ?", Math.floor(now / 1000));
  tdo.sql.exec("DELETE FROM idem WHERE created < ?", now - 86_400_000);
  tdo.sql.exec("DELETE FROM sent WHERE at < ?", now - 7 * 86_400_000);
  const profiles = topicProfiles().filter((p) => hasTables(tdo, p));
  for (const p of profiles) await p.housekeep(tdo, now);
  await deadletters.flushSuppressed(tdo, now);
  const rentDue = await rent.billRent(tdo, now);
  await money.returnLeases(tdo, false);
  // Every minute while there is a lease to return; otherwise only when connections owe enough rent
  // to bill or something stored expires, so a quiet topic doesn't cost rows every minute.
  let next = tdo.leases.length > 0 ? Math.min(now + ALARM_MS, rentDue) : rentDue;
  const expiry = tdo.sql.exec<{ t: number | null }>(`SELECT MIN(t) AS t FROM (SELECT MIN(expires) * 1000 AS t FROM messages
    UNION ALL SELECT MIN(expires) * 1000 FROM traces UNION ALL SELECT MIN(created) + 86400000 FROM idem)`).one().t;
  if (expiry !== null) next = Math.min(next, Math.max(now + ALARM_MS, expiry + 1000));
  for (const p of profiles) {
    const due = p.nextDue(tdo, now);
    if (due !== null) next = Math.min(next, Math.max(now + ALARM_MS, due));
  }
  const suppressedDue = deadletters.suppressedDue(tdo);
  if (suppressedDue !== Infinity) next = Math.min(next, Math.max(now + 1000, suppressedDue));
  if (next !== Infinity) await tdo.ctx.storage.setAlarm(next);
}

/** Test/ops hook: return all leases now. */
export async function flushLeases(tdo: TopicDO): Promise<void> {
  await money.returnLeases(tdo, true);
}
