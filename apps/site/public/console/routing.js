// How the account's topics feed each other (ROUTING_PLAN.md): topic forwards (endpoints of kind
// `topic`) and dead-letter topics. Pure: takes GET /v1/topics, /v1/endpoints and /v1/subscriptions
// payloads and returns plain data or HTML for the console.

import { esc } from "./html.js";

/**
 * @typedef {{ forwardsTo: { topic: string; paused: boolean }[]; fedBy: { topic: string; paused: boolean }[]; deadLettersTo: string | null; deadLettersFrom: string[] }} TopicLink
 */

/**
 * @param {any[]} topics @param {any[]} endpoints @param {any[]} subscriptions
 * @returns {Map<string, TopicLink>}
 */
export function topicLinks(topics, endpoints, subscriptions) {
  /** @type {Map<string, TopicLink>} */
  const links = new Map();
  /** @param {string} name */
  const at = (name) => {
    let entry = links.get(name);
    if (!entry) {
      entry = { forwardsTo: [], fedBy: [], deadLettersTo: null, deadLettersFrom: [] };
      links.set(name, entry);
    }
    return entry;
  };
  for (const t of topics) at(t.name);
  const forwards = new Map(endpoints.filter((e) => e.kind === "topic").map((e) => [e.id, e.address]));
  for (const s of subscriptions) {
    const target = forwards.get(s.endpoint_id);
    if (!target) continue;
    at(s.topic).forwardsTo.push({ topic: target, paused: !!s.paused });
    at(target).fedBy.push({ topic: s.topic, paused: !!s.paused });
  }
  for (const t of topics) {
    const dl = t.policy?.dead_letter;
    if (!dl) continue;
    at(t.name).deadLettersTo = dl;
    at(dl).deadLettersFrom.push(t.name);
  }
  return links;
}

/** The Topics table's routing cell: where a topic's messages go and what feeds it.
 *  @param {string} name @param {Map<string, TopicLink>} links */
export function routingCell(name, links) {
  const l = links.get(name);
  if (!l) return "";
  /** @param {string} t @param {boolean} [paused] */
  const code = (t, paused) => `<code>${esc(t)}</code>${paused ? ' <span class="bad">paused</span>' : ""}`;
  const parts = [
    l.forwardsTo.length ? `forwards to ${l.forwardsTo.map((f) => code(f.topic, f.paused)).join(", ")}` : "",
    l.fedBy.length ? `fed by ${l.fedBy.map((f) => code(f.topic, f.paused)).join(", ")}` : "",
    l.deadLettersTo ? `dead letters to ${code(l.deadLettersTo)}` : "",
    l.deadLettersFrom.length ? `dead letters from ${l.deadLettersFrom.map((t) => code(t)).join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("<br>") : '<span class="muted">—</span>';
}

/** What else deleting `name` affects, as sentences for the confirm dialog (empty when nothing).
 *  @param {string} name @param {Map<string, TopicLink>} links */
export function deleteEffects(name, links) {
  const l = links.get(name);
  if (!l) return [];
  /** @param {string[]} xs */
  const list = (xs) => [...new Set(xs)].join(", ");
  const out = [];
  const into = l.fedBy.filter((f) => !f.paused);
  if (into.length) out.push(`Forwards into it from ${list(into.map((f) => f.topic))} will be paused.`);
  if (l.forwardsTo.length) out.push(`Its forwards to ${list(l.forwardsTo.map((f) => f.topic))} will be removed.`);
  const dlFrom = l.deadLettersFrom.filter((t) => t !== name);
  if (dlFrom.length) out.push(`${list(dlFrom)} use${dlFrom.length === 1 ? "s" : ""} it as a dead-letter topic: those dead letters will fail until you pick another.`);
  return out;
}

/** A topic endpoint whose target topic no longer exists (its subscriptions were paused when it was deleted).
 *  @param {{ kind: string; address: string }} endpoint @param {Set<string>} topicNames */
export function missingForwardTarget(endpoint, topicNames) {
  return endpoint.kind === "topic" && !topicNames.has(endpoint.address);
}
