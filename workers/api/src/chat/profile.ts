// Chat as a profile of the relay (CORE_BOUNDARY_PLAN.md §3.2): a workspace gives out the names of
// its rooms, members' inboxes and command topics, and decides who a caller is in them.
import { parseChatTopic } from "@subetha/sdk/chat";
import { doPublish } from "../publish-routes.ts";
import type { RelayProfile } from "../relay-profile.ts";
import { chatAccounts } from "./account.ts";
import { authenticateBridge, registerChatBridgeRoutes } from "./bridges.ts";
import { registerCommandGrantRoutes } from "./command-grants.ts";
import { registerCommandRoutes } from "./commands.ts";
import { registerE2eeRoutes } from "./e2ee.ts";
import { registerCrossSearchRoute, registerHistoryRoutes } from "./history.ts";
import { chatPrincipal, identify } from "./identity.ts";
import { registerIntegrationRoutes } from "./integrations.ts";
import { registerJoinRoutes } from "./join.ts";
import { registerChatLinkRoutes } from "./links.ts";
import { chatMcp } from "./mcp/profile.ts";
import { registerPersonalFeedRoutes } from "./personal-feeds.ts";
import { isWorkspace } from "./route-helpers.ts";
import { registerChatRoutes } from "./routes.ts";
import { WORKSPACE_SETUP } from "./setup-authorization.ts";
import { ELSEWHERE, NO_ROOM } from "./types.ts";

export const chatRelayProfile: RelayProfile = {
  async claim(env, topic) {
    const room = parseChatTopic(topic);
    return room && (await isWorkspace(env, room.workspace)) ? { missing: NO_ROOM, elsewhere: ELSEWHERE } : null;
  },
  identify: async (env, p, topic) => parseChatTopic(topic) ? identify(env, p) : p,
  signIn: authenticateBridge,
  handleGrant: WORKSPACE_SETUP,
  mcp: chatMcp,
  accounts: chatAccounts,
  routes(app) {
    // Before the workspace routes, where "links", "bridges", "bridge-requests" and "me" would read
    // as the names of workspaces.
    registerChatLinkRoutes(app, chatPrincipal);
    registerChatBridgeRoutes(app, chatPrincipal);
    registerCrossSearchRoute(app, chatPrincipal);
    registerPersonalFeedRoutes(app, chatPrincipal);
    registerChatRoutes(app, chatPrincipal, doPublish);
    registerJoinRoutes(app, chatPrincipal);
    registerCommandRoutes(app, chatPrincipal);
    registerCommandGrantRoutes(app, chatPrincipal);
    registerIntegrationRoutes(app, chatPrincipal);
    registerHistoryRoutes(app, chatPrincipal);
    registerE2eeRoutes(app, chatPrincipal);
  },
};
