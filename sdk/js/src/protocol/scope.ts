// Topic patterns in API token scopes and devicebasedauth.org grant resources (spec §1.4).
//
//   "*"                    every topic
//   "@alice/doorbell"      one topic (or a secret t_… topic)
//   "@alice/*"             every topic of @alice
//   "@alice/pages_*"       a namespace: every topic of @alice whose name starts with "pages_"
//
// A namespace prefix never contains "_", so the "_" before "*" is a separator: "@alice/pages_*"
// matches "@alice/pages_notes" but never "@alice/pages-pro_x". The topic grammar is unchanged.
//
// In devicebasedauth.org grant resources, "@me/" stands for the linked account's handle, so a
// static web app can request "@me/pages_*" before it knows the handle.

import { HANDLE_RE, isTopic } from "./topic.ts";

const HANDLE = "[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?";
/** "@handle/*" or "@handle/<prefix>_*", with a namespace prefix of 1–63 letters, digits and "-". */
export const TOPIC_WILDCARD_RE = new RegExp(`^@${HANDLE}/(?:\\*|[A-Za-z0-9-]{1,63}_\\*)$`);

/** A topic pattern subetha accepts in token scopes: "*", a topic, "@handle/*" or "@handle/<prefix>_*". */
export function isTopicPattern(s: unknown): s is string {
  return typeof s === "string" && (s === "*" || isTopic(s) || TOPIC_WILDCARD_RE.test(s));
}

/** Does a topic pattern (see isTopicPattern) match a topic? Anything else matches nothing. */
export function topicPatternMatches(pattern: string, topic: string): boolean {
  if (pattern === "*") return true;
  if (TOPIC_WILDCARD_RE.test(pattern)) return topic.startsWith(pattern.slice(0, -1));
  return pattern === topic;
}

// "@*/<start>-*_<end>" is topics under any handle whose names have this shape, where "*" is letters, digits
// and "-" as in a namespace. Only `notify` scopes take one: whose topics those are, and who may have them
// delivered, is checked topic by topic.
const NOTIFY_SHAPE_RE = /^@\*\/([A-Za-z0-9-]{0,62}-)\*(_[A-Za-z0-9-]{1,62})$/;

// A pattern the `notify` scope accepts: a topic pattern, or "@*/<start>-*_<end>".
export function isNotifyPattern(s: unknown): s is string {
  return isTopicPattern(s) || (typeof s === "string" && NOTIFY_SHAPE_RE.test(s));
}

/** Does a `notify` pattern (see isNotifyPattern) match a topic? */
export function notifyPatternMatches(pattern: string, topic: string): boolean {
  const shape = NOTIFY_SHAPE_RE.exec(pattern);
  if (!shape) return topicPatternMatches(pattern, topic);
  const [start, end] = [shape[1]!, shape[2]!], name = topic.startsWith("@") ? topic.slice(topic.indexOf("/") + 1) : "";
  return name.startsWith(start) && name.endsWith(end) && /^[A-Za-z0-9-]+$/.test(name.slice(start.length, -end.length));
}

/** The handle placeholder in devicebasedauth.org grant resources. */
export const ME_PREFIX = "@me/";

/**
 * A devicebasedauth.org grant resource with "@me/" resolved to the linked account's handle, or null
 * when it names "@me/" and the account has no handle (the resource then matches nothing).
 * Other resources come back unchanged.
 */
export function resolveMeResource(resource: string, handle: string | null): string | null {
  if (!resource.startsWith(ME_PREFIX)) return resource;
  if (!handle || !HANDLE_RE.test(handle)) return null;
  return `@${handle}/${resource.slice(ME_PREFIX.length)}`;
}
