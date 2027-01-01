// What a room tells its workspace about a stored event: activity for unreads, thread follows and
// notifications (spec/chat.md §8), and the answers to commands (§3.5).
import { CHAT_MARKDOWN, commandOf, parse, toPlainText } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import type { ChatActivity, CommandResponse } from "../../chat/types.ts";
import type { TopicMeta } from "../../types.ts";
import { chatMessage } from "../topic-chat.ts";
import type { ChatTopicDO } from "./topic.ts";

/** What an edit or a reaction was made to, as it was before. */
export interface ActivityTarget { mentions?: string[]; targetAuthor?: string | null; targetThread?: string; targetText?: string }

/**
 * Read before an edit or a reaction is applied, so that mentions an edit adds and the author of a
 * message someone reacts to can be notified.
 */
export function activityTarget(tdo: ChatTopicDO, topic: string, env: Envelope): ActivityTarget | undefined {
  const c = env.chat;
  if ((c?.kind !== "edit" && c?.kind !== "react") || !c.target) return;
  const target = chatMessage(tdo.sql, topic, c.target.toUpperCase());
  if (!target) return;
  const thread = target.thread ? { targetThread: target.thread } : {};
  if (c.kind === "edit") {
    const prev = new Set(target.mentions ?? []);
    return { mentions: (Array.isArray(c.mentions) ? c.mentions : []).filter((m) => !prev.has(m)), ...thread };
  }
  let text = "";
  if (target.enc !== undefined) text = "(encrypted message)";
  else if (typeof target.message === "string") text = target.content_type === "text/plain" ? target.message : toPlainText(parse(target.message));
  if ([...text].length > 120) text = [...text].slice(0, 119).join("") + "…";
  return { targetAuthor: (target.from as { account?: string } | undefined)?.account ?? null, ...thread, ...(text ? { targetText: text } : {}) };
}

/** Passes a stored event on to the workspace, without making its publisher wait. */
export function tellWorkspace(tdo: ChatTopicDO, meta: TopicMeta, env: Envelope, id: string, time: number, target: ActivityTarget | undefined): void {
  const c = env.chat;
  if (!c) return;
  if (meta.policy.chat!.kind === "command") {
    // A response goes on to the person who ran the command, or to the room (the workspace posts it).
    if (c.kind === "response") tdo.ctx.waitUntil(routeResponse(tdo, meta, env, id));
    return;
  }
  const from = (env.from as { account?: string } | undefined)?.account ?? null;
  if (["post", "reply", "system", "delete"].includes(c.kind) || (c.kind === "edit" && !!target?.mentions?.length) || (c.kind === "react" && !!target?.targetAuthor && target.targetAuthor !== from)) {
    tdo.ctx.waitUntil(reportActivity(tdo, meta, env, id, time, target));
  }
}

/** Tells the room's workspace about a stored post, reply, edit, reaction or delete; failures are only logged. */
async function reportActivity(
  tdo: ChatTopicDO,
  meta: TopicMeta,
  env: Envelope,
  id: string,
  time: number,
  extra: ActivityTarget = {},
) {
  try {
    const ws = meta.policy.chat!.workspace.replace(/^@/, "");
    const c = env.chat!;
    const from = env.from as { account?: string; handle?: string } | undefined;
    let text = "";
    const emoji = c.kind === "react" ? (typeof env.message === "string" ? env.message : (typeof c.emoji === "string" ? c.emoji : "")) : "";
    if (c.kind === "react") {
      text = extra.targetText ? `${emoji} on "${extra.targetText}"`.trim() : emoji;
    } else if (env.enc !== undefined) {
      text = "(encrypted message)";
    } else if (typeof env.message === "string") {
      text = env.content_type === "text/plain" ? env.message : toPlainText(parse(env.message));
    }
    if (!text && Array.isArray(env.attachments)) text = env.attachments.map((a) => `[${(a as { name?: string }).name ?? "file"}]`).join(" ");
    const thread = c.thread ? c.thread.toUpperCase() : extra.targetThread;
    const a: ChatActivity = {
      room: meta.name.slice(meta.name.indexOf("/") + 1), id, kind: c.kind, time,
      ...(thread ? { thread } : {}), ...(c.broadcast ? { broadcast: true } : {}), ...(c.target ? { target: c.target.toUpperCase() } : {}),
      author: from?.account ?? null, ...(from?.handle ? { handle: from.handle } : {}),
      mentions: extra.mentions ?? (Array.isArray(c.mentions) ? c.mentions : []),
      text: [...text].length > 500 ? [...text].slice(0, 499).join("") + "…" : text,
      ...((c.kind === "post" || c.kind === "reply") && env.enc === undefined && typeof env.message === "string" ? { message: env.message, content_type: env.content_type ?? "text/plain" } : {}),
      ...(Array.isArray(c.deny) && c.deny.length ? { deny: c.deny } : {}),
      ...(extra.targetAuthor !== undefined ? { targetAuthor: extra.targetAuthor } : {}),
      ...(emoji ? { emoji } : {}),
    };
    const stub = tdo.env.WORKSPACE.get(tdo.env.WORKSPACE.idFromName(ws)) as unknown as { onChatEvent(a: ChatActivity): Promise<unknown> };
    await stub.onChatEvent(a);
  } catch (e) {
    console.error("chat activity", meta.name, e);
  }
}

/** Hands a stored response, with the invocation it answers, to the workspace (spec/chat.md §3.5). */
async function routeResponse(tdo: ChatTopicDO, meta: TopicMeta, env: Envelope, id: string) {
  try {
    const ws = meta.policy.chat!.workspace.replace(/^@/, "");
    const target = env.chat!.target!.toUpperCase();
    const cmd = chatMessage(tdo.sql, meta.name, target);
    const invocation = cmd ? commandOf({ message: cmd.message, chat: { kind: "command" } }) : null;
    if (!invocation) return;
    const from = env.from as { account?: string; handle?: string } | undefined;
    const stub = tdo.env.WORKSPACE.get(tdo.env.WORKSPACE.idFromName(ws)) as unknown as { onCommandResponse(r: CommandResponse): Promise<unknown> };
    await stub.onCommandResponse({
      command: target, invocation, id, by: from?.account ?? "", ...(from?.handle ? { handle: from.handle } : {}),
      message: String(env.message ?? ""), content_type: env.content_type === CHAT_MARKDOWN ? CHAT_MARKDOWN : "text/plain",
      visibility: env.chat!.visibility === "in_channel" ? "in_channel" : "ephemeral",
    });
  } catch (e) {
    console.error("chat command response", meta.name, e);
  }
}
