import { DBA_AUDIENCE, DBA_NAMESPACE } from "./dba.ts";
import { ApiError } from "./errors.ts";
import type { Env } from "./types.ts";

/**
 * The actions a devicebasedauth.org credential can be granted here, as DBA's approval pages show them.
 * DBA's own copy (src/services/first-party.js there) must match; its production check compares them.
 */
export const DBA_CATALOG: Record<string, string> = {
  "session": "Sign in to subetha.us.",
  "account:read": "Read balance, reservations, caps, account status and usage totals.",
  "account:link": "Link this devicebasedauth.org account to a SubEtha account (new or via a one-time link code) from a terminal, with your gate approval each time.",
  "publish": "Publish messages to topics (resources: topic names or \"@handle/*\"), paid from your subetha balance.",
  "subscribe": "Receive messages from topics (resources: topic names or \"@handle/*\").",
  "notify": "Register Web Push endpoints owned by this device and subscribe them to topics (resources: topic names or patterns such as \"@me/pages_*\", as for subetha:subscribe; each topic must pass both). Deleted when the device's credential is revoked.",
  "topics:setup": "Create topics and set whether anyone may read them, how long they are kept, spending caps, rate limits, min_priority, dead_letter, dead_letter_on, and quiet_hours (resources: topic names or patterns such as \"@me/pages_*\"). Who may publish or read, transports and other settings stay with the account.",
  "routing:read": "List endpoints and subscriptions bound to matching topics (resources: topic names or patterns such as \"@me/alerts_*\"). Endpoints and subscriptions for other topics stay hidden.",
  "routing:write": "Create, verify, rename, set inbound_topic on, and delete endpoints used only by matching topics, and manage subscriptions (filters, escalation, pause) on those topics (resources: topic names or patterns). Routing to a new destination asks devicebasedauth.org online.",
  "tokens:write": "Create scoped, daily-capped SubEtha API tokens (never admin) for matching topics with your gate approval each time, list them, and revoke them without approval. Token secrets are sealed to a caller-supplied P-256 public key.",
  "reports:setup": "Turn problem reports from anyone on or off for matching topics, paid from your subetha balance: which keys can read them, how long they are kept and their limits, with your gate approval each time (resources: topic names or patterns such as \"@me/app-reports\"). Creates the topic when there is none. A device cannot raise the daily spending cap.",
  "workspaces:setup": "Create a workspace on a matching @handle, including claiming the handle when requested, or make an unfunded invite for a member or guest. Your approval is required for each workspace and each invite.",
  "workspaces:channels:write": "Create channels in matching @handle workspaces where this credential can act as a member.",
};

const DBA_GATED_ACTIONS: Record<string, { require: true; fail_open: false }> = {
  "account:link": { require: true, fail_open: false },
  "tokens:write": { require: true, fail_open: false },
  "reports:setup": { require: true, fail_open: false },
  "workspaces:setup": { require: true, fail_open: false },
};

/**
 * GET /.well-known/dba-audience.json: this site's audience, so its owner registers or updates it at
 * devicebasedauth.org by entering the domain (DBA spec/audience-setup.md). DBA_AUDIENCE_ACCOUNTS
 * (comma-separated DBA account ids, not a secret) names who may register it. Credentials are only
 * accepted for subetha.us, so no other public host, such as staging or www, offers itself.
 */
export function audienceSetup(request: Request, env: Env, origin: string) {
  const url = new URL(request.url);
  if (url.origin !== new URL(origin).origin || (env.ENVIRONMENT !== "local" && url.hostname !== DBA_AUDIENCE)) {
    return new ApiError("not_found", "No devicebasedauth.org audience on this origin").toResponse();
  }
  const at = (path: string) => new URL(path, url.origin).href;
  return Response.json({
    format: "dba-audience/1",
    hostname: url.host,
    accounts: (env.DBA_AUDIENCE_ACCOUNTS ?? "").split(",").map(id => id.trim()).filter(Boolean),
    link_url: at("/console/#tab=devices"),
    audience: {
      namespace: DBA_NAMESPACE,
      description: "SubEtha: send and receive messages between any devices over any transport, paid per message.",
      catalog: Object.entries(DBA_CATALOG).map(([action, description]) => ({ action: `${DBA_NAMESPACE}:${action}`, description, ...(DBA_GATED_ACTIONS[action] ? { gates: DBA_GATED_ACTIONS[action] } : {}) })),
      redirect_uris: [at("/auth/dba/callback"), "https://staging.subetha.us/auth/dba/callback", "https://clerk.subetha.us/v1/oauth_callback"],
      revocation_webhook: at("/v1/dba/events")
    }
  }, { headers: { "Cache-Control": "no-store" } });
}
