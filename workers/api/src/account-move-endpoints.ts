// The endpoints subscribed to a topic, when the topic goes to another account (account-moves.ts), or
// the chat inbox of a member whose account does (account-join.ts).
import { ulid } from "@subetha/sdk/protocol";
import { endpointFate, type MovingEndpoint } from "./account-move-plan.ts";
import type { EndpointRecord } from "./endpoint-model.ts";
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
