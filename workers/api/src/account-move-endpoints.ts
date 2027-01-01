// The endpoints subscribed to a topic, when the topic goes to another account (account-moves.ts), or
// the account that put them there joins another (account-join.ts).
import { ulid } from "@subetha/sdk/protocol";
import { endpointFate, type MovingEndpoint } from "./account-move-plan.ts";
import { syncTopicSubscriptions, type EndpointRecord } from "./endpoint-model.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import type { Env } from "./types.ts";

/** The statements that give a topic's endpoints to `to`, and where each one that goes along is then. */
export async function endpointRows(env: Env, topic: string, from: string, to: string, moving: ReadonlySet<string>, teams: ReadonlySet<string>) {
  const db = env.DB, now = Date.now(), rows: D1PreparedStatement[] = [], nowAt = new Map<string, string>();
  for (const e of (await endpointQueries.onTopics(db).bind(JSON.stringify([topic]), from).all<MovingEndpoint>()).results) {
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
  return { rows, nowAt };
}

/** The endpoints an account put on a topic that isn't its own go along to the other one. */
export async function moveSubscriptions(env: Env, topic: string, from: string, to: string): Promise<void> {
  const { rows } = await endpointRows(env, topic, from, to, new Set([topic]), new Set());
  if (rows.length) await env.DB.batch(rows);
  await syncTopicSubscriptions(env, topic);
}
