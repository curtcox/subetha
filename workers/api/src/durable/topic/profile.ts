// How a profile takes part in a topic (CORE_BOUNDARY_PLAN.md §3.1). A profile applies to the topics
// whose policy has its field. It may also manage them: then it decides who may publish and read.
import type { Envelope, Transport } from "@subetha/sdk/protocol";
import { rpcError } from "../../errors.ts";
import { POLICY_FIELDS, type TopicPolicy } from "../../model.ts";
import type { PriceSku } from "../../price-table.ts";
import { topicProfiles } from "../../profiles.ts";
import type { Caller, TopicMeta } from "../../types.ts";
import type { TopicDO } from "../topic.ts";

/** One publish to a managed topic, as its manager sees it. */
export interface ManagedPublish {
  meta: TopicMeta;
  caller: Caller;
  signed: boolean;
  dryRun: boolean;
  /** PublishInput.relay: what the profile's own code says about a message it publishes. */
  relay: unknown;
  /** What `begin` returned. */
  ready: unknown;
}

/** How a message is delivered and priced, beyond what the topic's policy says. */
export interface Terms {
  /** Only to live connections, never to queued subscriptions. */
  liveOnly?: boolean;
  /** Queued transports it doesn't go to. */
  without?: ReadonlySet<Transport>;
  /** Charged to the publisher on top of `publish`. */
  sku?: PriceSku;
}

export interface Stored {
  /** Ids of stored messages this one deleted. */
  purged: string[];
}

/**
 * Decides who may publish to and read a topic. While a publish waits, another can run in the same
 * topic, so only `begin` may wait; `stored` starts what needs to with `waitUntil`.
 */
export interface TopicManager {
  /** What such a topic is, for a refusal: "a chat topic". */
  what: string;
  /** Why its owner can't change it with the topic routes. */
  elsewhere: string;
  /** The only account that may subscribe endpoints to it, when that isn't the owner, and what others are told. */
  routedBy?(policy: TopicPolicy): { account: string; refusal: string } | null;
  /** Before anything is checked. */
  begin(tdo: TopicDO): Promise<unknown>;
  /** Refuses callers who may not publish, before looking for duplicates. */
  authorize(tdo: TopicDO, env: Envelope, p: ManagedPublish): void;
  /** Checks the message, once it isn't a duplicate and before it is paid for; returns it with `from`. */
  accept(tdo: TopicDO, env: Envelope, p: ManagedPublish): Envelope;
  terms(tdo: TopicDO, env: Envelope, p: ManagedPublish): Terms;
  /** In the transaction that stores the message. */
  store(tdo: TopicDO, env: Envelope, p: ManagedPublish, row: { id: string; seq: number; expires: number }): Stored;
  /** After delivery to live connections, with what `store` returned. */
  stored(tdo: TopicDO, env: Envelope, p: ManagedPublish, row: { id: string; time: number }, result: Stored): void;
  canRead(tdo: TopicDO, caller: Caller): boolean;
  /** Whose connection this is (WsAttachment.account). */
  identity(tdo: TopicDO, caller: Caller): string | null;
}

export interface TopicProfile {
  /** Its field in a topic's policy. */
  field: string;
  /** Creates its tables, if they aren't there. Only topics it applies to, or did, have them. */
  schema: string;
  /** One of them, to tell whether they are there. */
  table: string;
  manager?: TopicManager;
  /** On the topic's alarm. */
  housekeep(tdo: TopicDO, nowMs: number): Promise<void>;
  /** When the alarm should next look (ms; one already past means soon), or null. */
  nextDue(tdo: TopicDO, nowMs: number): number | null;
  /** When the topic is deleted, before its tables are emptied. */
  destroy?(tdo: TopicDO): Promise<void>;
}

const UNMANAGED = "this relay doesn't have what manages this topic";
const refuse = (): never => { throw rpcError("forbidden", UNMANAGED); };
/** Manages a topic whose profile this relay doesn't have: nobody publishes to it or reads it. */
const CLOSED: TopicManager = {
  what: "a topic this relay can't manage", elsewhere: UNMANAGED, routedBy: () => ({ account: "", refusal: UNMANAGED }),
  begin: async () => refuse(), authorize: refuse, accept: refuse, terms: refuse, store: refuse, stored: refuse,
  canRead: () => false, identity: () => null,
};

/** What manages a topic with this policy, or null when its owner does. A field nobody knows closes the topic. */
export function managedBy(policy: TopicPolicy | null | undefined): TopicManager | null {
  for (const [field, value] of Object.entries(policy ?? {})) {
    if (value === undefined || Object.hasOwn(POLICY_FIELDS, field)) continue;
    const profile = topicProfiles().find((p) => p.field === field);
    if (!profile) return CLOSED;
    if (profile.manager) return profile.manager;
  }
  return null;
}

/** Whether the profile applies to a topic with this policy. */
const applies = (p: TopicProfile, policy: TopicPolicy | null | undefined) => (policy as Record<string, unknown> | null | undefined)?.[p.field] !== undefined;

/** Creates the tables of the profiles that apply to a topic with this policy. */
export function createTables(sql: SqlStorage, policy: TopicPolicy | null | undefined): void {
  for (const p of topicProfiles()) if (applies(p, policy)) sql.exec(p.schema);
}

/** Whether the profile's tables are here: it applies to this topic, or once did and may have left something. */
export function hasTables(tdo: TopicDO, p: TopicProfile): boolean {
  return applies(p, tdo.meta?.policy) || tdo.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", p.table).toArray().length > 0;
}

export const isClosed = (policy: TopicPolicy | null | undefined): boolean => managedBy(policy) === CLOSED;
