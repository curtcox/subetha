// Control plane for endpoints (verified destinations), subscriptions (topic → endpoint), and
// inbound provider hooks (Twilio, Slack). PLAN §6, §9, §11.
import { registerDeviceRoutes } from "./devices.ts";
import { registerInspectorRoutes } from "./inspector.ts";
import { registerPushCredentialRoutes } from "./push-credentials.ts";
import { type App, type PrincipalFn } from "./endpoint-model.ts";
import { registerEndpointRoutes } from "./endpoint-routes.ts";
import { registerSubscriptionRoutes } from "./subscription-routes.ts";
import { registerTwilioHooks } from "./twilio-hooks.ts";
import { registerSlackRoutes } from "./slack-routes.ts";

export function registerControlRoutes(app: App, principal: PrincipalFn) {
  registerDeviceRoutes(app, principal);
  registerInspectorRoutes(app, principal);
  registerPushCredentialRoutes(app, principal);
  registerEndpointRoutes(app, principal);
  registerSubscriptionRoutes(app, principal);
  registerTwilioHooks(app);
  registerSlackRoutes(app, principal);
}
