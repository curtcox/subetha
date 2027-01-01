// The TopicDO the relay exports (index.ts): a topic, with chat's state and its own operations.
import type { ChatMessage } from "@subetha/sdk/chat";
import { Buckets } from "../../buckets.ts";
import type { ChatAccess, ChatHistoryParams } from "../../chat/types.ts";
import { rpcError, type RpcResult } from "../../errors.ts";
import type { Caller, Env } from "../../types.ts";
import { RoomArchive } from "../topic-archive.ts";
import { TopicDO } from "../topic.ts";
import * as housekeeping from "./housekeeping.ts";
import * as reads from "./reads.ts";

export class ChatTopicDO extends TopicDO {
  /** Abuse limits per member (chat/limits.ts): in memory, like the topic's own rate limit. */
  readonly chatBuckets = new Buckets();
  /** Who may read and post, pushed by the workspace (chat/types.ts). */
  chatAccess: ChatAccess | null;
  archiveObj: RoomArchive | null = null;
  searchFlushing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.chatAccess = this.kv.get<ChatAccess>("chat_access");
  }

  /** The room's history archive (topic-archive.ts). */
  get archive(): RoomArchive {
    if (!this.archiveObj) this.archiveObj = new RoomArchive(this.sql, this.env.FILES, this.meta?.name ?? "");
    return this.archiveObj;
  }
  /** Reads past retention need the archive's rent paid. */
  readonly allowArchive = () => {
    if (this.kv.get<boolean>("archive_unpaid")) throw rpcError("insufficient_balance", "the workspace owner's balance doesn't cover the history archive");
  };

  async setChatAccess(access: ChatAccess): Promise<void> { return reads.setChatAccess(this, access); }
  async chatHistory(caller: Caller, params: ChatHistoryParams): Promise<RpcResult<{ messages: ChatMessage[]; has_more: boolean }>> { return reads.chatHistory(this, caller, params); }
  async chatMessage(caller: Caller, id: string): Promise<RpcResult<ChatMessage>> { return reads.chatMessage(this, caller, id); }
  async chatExport(caller: Caller, after: number, limit: number): Promise<RpcResult<{ messages: (ChatMessage & { seq: number })[]; next: number | null }>> { return reads.chatExport(this, caller, after, limit); }
  /** Test/ops hook: run the room's housekeeping as if it were `nowSec`. */
  async chatHousekeepingAt(nowSec: number): Promise<void> { return housekeeping.housekeep(this, nowSec); }
}
