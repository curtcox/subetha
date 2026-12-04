// Chat topic names and permalinks (spec/chat.md §2). A workspace is a handle; its chat topics use
// namespace prefixes (spec §1.4) so tokens and DBA grants can be scoped to them.

import { base32Encode, utf8 } from "../protocol/encoding.ts";
import { ULID_RE } from "../protocol/ulid.ts";

export const CHANNEL_NAME_RE = /^[a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?$/;
export const COMMAND_NAME_RE = /^[a-z](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;
export const WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const MEMBER_SUFFIX_RE = /^[a-z0-9-]{1,16}$/;
const ACCOUNT_ID_RE = /^acct_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Mention keywords; reserved as handles. */
export const MENTION_KEYWORDS = ["here", "channel", "everyone"] as const;

export type ChatTopic =
  | { workspace: string; kind: "channel"; name: string }
  | { workspace: string; kind: "dm"; id: string }
  | { workspace: string; kind: "member"; member: string; suffix: string }
  | { workspace: string; kind: "command"; name: string };

const bad = (what: string, v: string) => new Error(`invalid ${what}: ${JSON.stringify(v)}`);

export function channelTopic(workspace: string, channel: string): string {
  if (!WORKSPACE_RE.test(workspace)) throw bad("workspace", workspace);
  if (!CHANNEL_NAME_RE.test(channel)) throw bad("channel name", channel);
  return `@${workspace}/c_${channel}`;
}

/** A member's own topics: `m-<handle>_<suffix>`, e.g. the inbox `m-alice_inbox`. */
export function memberTopic(workspace: string, handle: string, suffix = "inbox"): string {
  if (!WORKSPACE_RE.test(workspace)) throw bad("workspace", workspace);
  if (!WORKSPACE_RE.test(handle)) throw bad("handle", handle);
  if (!MEMBER_SUFFIX_RE.test(suffix)) throw bad("member topic suffix", suffix);
  return `@${workspace}/m-${handle}_${suffix}`;
}

export function commandTopic(workspace: string, command: string): string {
  if (!WORKSPACE_RE.test(workspace)) throw bad("workspace", workspace);
  if (!COMMAND_NAME_RE.test(command)) throw bad("command name", command);
  return `@${workspace}/k_${command}`;
}

/**
 * The direct-message topic for a set of accounts: `d_` + the first 26 base32 characters of
 * SHA-256("subetha-dm-v1\n" + workspace + "\n" + sorted unique account ids joined by "\n"); an
 * end-to-end encrypted DM (`encrypted`) hashes "subetha-dm-e2ee-v1" instead, so it is a different room.
 * The same members always get the same topic.
 */
export async function dmTopic(workspace: string, accountIds: string[], o: { encrypted?: boolean } = {}): Promise<string> {
  if (!WORKSPACE_RE.test(workspace)) throw bad("workspace", workspace);
  const ids = [...new Set(accountIds)].sort();
  if (ids.length < 1 || ids.length > 32) throw new Error("a DM has 1 to 32 members");
  for (const id of ids) if (!ACCOUNT_ID_RE.test(id)) throw bad("account id", id);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(`${o.encrypted ? "subetha-dm-e2ee-v1" : "subetha-dm-v1"}\n${workspace}\n${ids.join("\n")}`) as BufferSource));
  return `@${workspace}/d_${base32Encode(digest).slice(0, 26)}`;
}

/** What kind of chat topic this is, or null for any other topic. */
export function parseChatTopic(topic: string): ChatTopic | null {
  const m = /^@([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/(.+)$/.exec(topic);
  if (!m) return null;
  const [, workspace, name] = m as unknown as [string, string, string];
  if (name.startsWith("c_") && CHANNEL_NAME_RE.test(name.slice(2))) return { workspace, kind: "channel", name: name.slice(2) };
  if (/^d_[a-z2-7]{26}$/.test(name)) return { workspace, kind: "dm", id: name.slice(2) };
  if (name.startsWith("k_") && COMMAND_NAME_RE.test(name.slice(2))) return { workspace, kind: "command", name: name.slice(2) };
  const mm = /^m-([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)_([a-z0-9-]{1,16})$/.exec(name);
  if (mm) return { workspace, kind: "member", member: mm[1]!, suffix: mm[2]! };
  return null;
}

export type Permalink =
  | { workspace: string; channel: string }
  | { workspace: string; channel: string; id: string; reply?: string };

/** `https://subetha.us/chat/@acme/general[/ID[?reply=ID]]`. */
export function permalink(base: string, p: Permalink): string {
  if (!WORKSPACE_RE.test(p.workspace)) throw bad("workspace", p.workspace);
  if (!CHANNEL_NAME_RE.test(p.channel)) throw bad("channel name", p.channel);
  let url = `${base.replace(/\/+$/, "")}/chat/@${p.workspace}/${p.channel}`;
  if ("id" in p) {
    if (!ULID_RE.test(p.id)) throw bad("message id", p.id);
    url += `/${p.id.toUpperCase()}`;
    if (p.reply !== undefined) {
      if (!ULID_RE.test(p.reply)) throw bad("message id", p.reply);
      url += `?reply=${p.reply.toUpperCase()}`;
    }
  }
  return url;
}

/** Parses a permalink on any host. Returns null if the URL isn't one. */
export function parsePermalink(url: string): Permalink | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const m = /^\/chat\/@([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?)(?:\/([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}))?\/?$/.exec(u.pathname);
  if (!m) return null;
  const [, workspace, channel, id] = m as unknown as [string, string, string, string | undefined];
  if (!id) return { workspace, channel };
  const reply = u.searchParams.get("reply");
  if (reply !== null && !ULID_RE.test(reply)) return null;
  return reply ? { workspace, channel, id: id.toUpperCase(), reply: reply.toUpperCase() } : { workspace, channel, id: id.toUpperCase() };
}
