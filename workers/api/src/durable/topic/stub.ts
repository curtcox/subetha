// The typed stub for a TopicDO, for callers and for its own operation modules.
import type { Env } from "../../types.ts";
import type { TopicDO } from "../topic.ts";

/** Typed RPC surface (Envelope's index signature defeats the generated Rpc types). */
export type TopicRpc = Pick<TopicDO, "configure" | "changeOwner" | "setTransform" | "destroy" | "setAccountTransports" | "setAccountPaused" | "setTier" | "getMeta" | "subscriberCounts" | "setSubscriptions" | "publish" | "checkAuth" | "poll" | "exportMessages" | "fetch" | "recordDelivery" | "deadLetter" | "chainLeft" | "chainClaim" | "redeliver" | "getTrace" | "ack" | "ackAs" | "isAcked" | "markSent" | "wasSent" | "flushLeases" | "closeDevice" | "closeToken" | "closeSignin" | "closeDbaDevices" | "setChatAccess" | "chatHistory" | "chatMessage" | "chatExport" | "sendReport" | "listReports" | "getReport" | "markReport" | "deleteReport" | "exportReports">;

export function topicStub(env: Env, topic: string): TopicRpc {
  return env.TOPIC.get(env.TOPIC.idFromName(topic)) as unknown as TopicRpc;
}
