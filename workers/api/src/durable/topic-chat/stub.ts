// The typed stub for a chat topic: what any topic answers, and chat's own operations.
import type { Env } from "../../types.ts";
import { topicStub, type TopicRpc } from "../topic/stub.ts";
import type { ChatTopicDO } from "./topic.ts";

type ChatTopicRpc = TopicRpc & Pick<ChatTopicDO, "setChatAccess" | "chatHistory" | "chatMessage" | "chatExport">;

export const roomStub = (env: Env, topic: string): ChatTopicRpc => topicStub(env, topic) as ChatTopicRpc;
