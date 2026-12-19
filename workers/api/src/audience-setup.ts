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
  "publish": "Publish messages to topics (resources: topic names or \"@handle/*\"), paid from your subetha balance.",
  "subscribe": "Receive messages from topics (resources: topic names or \"@handle/*\").",
  "notify": "Register Web Push endpoints owned by this device and subscribe them to topics (resources: topic names or patterns such as \"@me/pages_*\", as for subetha:subscribe; each topic must pass both). Deleted when the device's credential is revoked.",
  "topics:setup": "Create topics and set whether anyone may read them, how long they are kept, and their spending caps and rate limits (resources: topic names or patterns such as \"@me/pages_*\"). Who may publish or read, transports and other settings stay with the account."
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
      catalog: Object.entries(DBA_CATALOG).map(([action, description]) => ({ action: `${DBA_NAMESPACE}:${action}`, description })),
      redirect_uris: [at("/auth/dba/callback"), "https://staging.subetha.us/auth/dba/callback", "https://clerk.subetha.us/v1/oauth_callback"],
      revocation_webhook: at("/v1/dba/events")
    }
  }, { headers: { "Cache-Control": "no-store" } });
}
