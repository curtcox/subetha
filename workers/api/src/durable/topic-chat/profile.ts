// Chat as a profile of its topics (spec/chat.md, CORE_BOUNDARY_PLAN.md §3.1): rooms, members' inboxes
// and command topics. The workspace sets each topic's policy and who is in it.
import { validateChatEvent, type LayerPolicy } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { operatorPolicy } from "../../chat/policy.ts";
import { CHAT_SYSTEM_FROM, ELSEWHERE, type ChatRelay } from "../../chat/types.ts";
import { rpcError } from "../../errors.ts";
import { chatWho } from "../../member.ts";
import type { Caller } from "../../types.ts";
import { RoomArchive } from "../topic-archive.ts";
import { applyChatEvent, archivedRow, CHAT_SCHEMA, CONTENT_KINDS, prepareChatEvent } from "../topic-chat.ts";
import { pendingSearch, queueChatSearchChange, SEARCH_OUTBOX_SCHEMA } from "../topic-search.ts";
import { PAID_PHONE } from "../topic/model.ts";
import type { ManagedPublish, Stored, Terms, TopicManager, TopicProfile } from "../topic/profile.ts";
import { searchStub } from "../search.ts";
import { activityTarget, tellWorkspace, type ActivityTarget } from "./activity.ts";
import { flushSearch, housekeep, nextDue, roomAllows } from "./housekeeping.ts";
import { chatLimit } from "./limits.ts";
import type { ChatTopicDO } from "./topic.ts";

interface ChatStored extends Stored { target?: ActivityTarget | undefined }

const kindOf = (p: ManagedPublish) => p.meta.policy.chat!.kind;
const relayOf = (p: ManagedPublish) => p.relay as ChatRelay | undefined;
const operatorOf = (p: ManagedPublish) => p.ready as LayerPolicy;
/** What the relay itself publishes: a notice in an inbox, a `system` event in a room, a command someone ran. */
function ownPublish(p: ManagedPublish): "system" | "command" | null {
  const as = relayOf(p)?.as;
  return as === "system" || (as === "command" && kindOf(p) === "command") ? as : null;
}

/** An event the relay publishes, which members can't. */
function relayEvent(env: Envelope, kind: "system" | "command", from: Record<string, unknown>): Envelope {
  const problems = validateChatEvent(env, { relay: true });
  if (problems.length || env.chat?.kind !== kind) throw rpcError("invalid_message", problems.join("; ") || `the relay publishes ${kind} events only`);
  return { ...env, from: { ...from } as Envelope["from"] };
}

const manager: TopicManager = {
  what: "a chat topic",
  elsewhere: ELSEWHERE,
  // A member routes their own inbox (spec/chat.md §8.3), not even the workspace owner who pays for it.
  routedBy: ({ chat }) => chat?.kind === "member" ? { account: chat.member ?? "", refusal: "only the member routes their own chat inbox" } : null,

  /** The operator's policy layer (cached per isolate; the kill switch). Inboxes have none. */
  async begin(tdo: ChatTopicDO) {
    return tdo.meta!.policy.chat!.kind === "member" ? {} : operatorPolicy(tdo.env);
  },

  // Members only, events checked against the projection, `from` attested (spec/chat.md §2).
  authorize(tdo: ChatTopicDO, env, p) {
    const own = ownPublish(p);
    if (kindOf(p) === "member" && own !== "system") throw rpcError("forbidden", "only the relay publishes to a member's inbox");
    if (!own) prepareChatEvent(tdo.sql, env, p.caller, tdo.chatAccess, p.signed, { membershipOnly: true });
  },

  accept(tdo: ChatTopicDO, env, p) {
    if (kindOf(p) === "member") return { ...env, from: { ...CHAT_SYSTEM_FROM } };
    const relay = relayOf(p), own = ownPublish(p);
    if (own === "system") return relayEvent(env, "system", CHAT_SYSTEM_FROM);
    if (own === "command" && relay?.as === "command") return relayEvent(env, "command", relay.from);
    const event = prepareChatEvent(tdo.sql, env, p.caller, tdo.chatAccess, p.signed, { operator: operatorOf(p), scheduled: relay?.as === "scheduled" });
    chatLimit(tdo, event, p.dryRun);
    return event;
  },

  terms(_tdo, env, p): Terms {
    const kind = kindOf(p), relay = relayOf(p);
    // An inbox notice that mechanism paid_escalation doesn't apply to leaves out the phone transports.
    if (kind === "member") return relay?.as === "system" && relay.paid === false ? { without: PAID_PHONE } : {};
    // Reactions, edits, deletes and pins are delivered live but never escalate to paid transports.
    // A command topic's invocations and responses go to every subscriber (its handler may be a webhook).
    return { sku: "chat_event", liveOnly: kind !== "command" && !CONTENT_KINDS.has(env.chat!.kind) };
  },

  store(tdo: ChatTopicDO, env, p, { id, seq, expires }): ChatStored {
    const kind = kindOf(p), topic = p.meta.name, event = { ...env, id };
    if (kind === "member") return { purged: [] };
    const target = kind === "command" ? undefined : activityTarget(tdo, topic, env);
    const purged = applyChatEvent(tdo.sql, event, seq, expires);
    queueChatSearchChange(tdo.sql, topic, tdo.chatAccess, event, (deny) => roomAllows(tdo, "search", operatorOf(p), deny));
    return { purged, target };
  },

  stored(tdo: ChatTopicDO, env, p, { id, time }, { purged, target }: ChatStored) {
    if (kindOf(p) === "member") return;
    if (pendingSearch(tdo.sql)) tdo.ctx.waitUntil(flushSearch(tdo));
    if (env.chat?.kind === "delete" && purged.length && archivedRow(tdo.sql, purged[0])) tdo.ctx.waitUntil(tdo.archive.purgeDeleted(tdo.ctx.storage).catch((e) => console.error("chat archive purge", e)));
    tellWorkspace(tdo, p.meta, env, id, time, target);
  },

  // Chat topics are read by the members in the workspace's snapshot (and the paying owner).
  // A member's inbox is theirs alone, not the paying owner's.
  // An AI client that is its own member (Caller.member), or is linked to an existing member here
  // (Caller.actsAs), reads as that member, not as the owner.
  canRead(tdo: ChatTopicDO, c) {
    const { kind } = tdo.meta!.policy.chat!, access = tdo.chatAccess, who = whoIs(tdo, c);
    if (kind === "member") return !!who && !!access?.members[who];
    if (kind === "channel" && access?.public_read && !access.private && !access.encrypted) return true;
    return !!who && ((who === c.accountId && c.accountId === tdo.meta!.owner) || !!access?.members[who]);
  },

  identity: whoIs,
};

function whoIs(tdo: Pick<ChatTopicDO, "meta">, c: Caller): string | null {
  return chatWho(c, tdo.meta?.policy.chat?.workspace);
}

export const chatProfile: TopicProfile = {
  field: "chat",
  schema: `${CHAT_SCHEMA}\n${SEARCH_OUTBOX_SCHEMA}`,
  table: "chat_messages",
  manager,
  async housekeep(tdo: ChatTopicDO, nowMs) {
    if (tdo.meta?.policy.chat) await housekeep(tdo, Math.floor(nowMs / 1000));
  },
  nextDue(tdo: ChatTopicDO, nowMs) {
    return tdo.meta?.policy.chat ? nextDue(tdo, nowMs) : null;
  },
  async destroy(tdo: ChatTopicDO) {
    const a = tdo.chatAccess, room = a && (a.kind === "channel" || a.kind === "dm") ? a : null;
    tdo.chatAccess = null;
    if (tdo.archiveObj) await tdo.archiveObj.destroy().catch((e) => console.error("chat archive destroy", e));
    else if (tdo.sql.exec("SELECT 1 FROM chat_archive_segments LIMIT 1").toArray().length && tdo.env.FILES) await new RoomArchive(tdo.sql, tdo.env.FILES, "").destroy().catch(() => {});
    tdo.archiveObj = null;
    if (room) await searchStub(tdo.env, room.workspace).dropRoom(room.room).catch((e) => console.error("chat search drop", e));
  },
};
