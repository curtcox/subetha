// SubEtha Chat REST API: /v1/chat/… (CHAT_PLAN.md §5, spec/openapi.yaml). Directory operations
// go to the workspace's WorkspaceDO; messages are ordinary publishes of chat events to the room's
// topic (so tokens, DBA grants, idempotency and pricing work as for any publish), and history is
// read from the topic's chat projection.
import type { Hono } from "hono";
import { type PublishFn, chatRouteKit } from "./route-helpers.ts";
import { registerWorkspaceRoutes } from "./workspace-routes.ts";
import { registerDirectoryRoutes } from "./directory-routes.ts";
import { registerMediaRoutes } from "./media-routes.ts";
import { registerAttentionRoutes } from "./attention-routes.ts";
import { registerMessageRoutes } from "./message-routes.ts";
import type { PrincipalFn, Vars } from "../http.ts";

export function registerChatRoutes(app: Hono<Vars>, principal: PrincipalFn, publish: PublishFn) {
  const kit = chatRouteKit(principal, publish);
  registerWorkspaceRoutes(app, kit);
  registerDirectoryRoutes(app, kit);
  registerMediaRoutes(app, kit);
  registerAttentionRoutes(app, kit);
  registerMessageRoutes(app, kit);
}
