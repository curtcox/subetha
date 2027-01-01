// Pluggable sign-in provider adapter (PRINCIPLES.md §3.3.2), mirroring delivery/senders.ts.
// Built-in provider: Clerk (clerk.ts). Other OIDC / session providers can register with
// registerSignInProvider() and be selected via env.SIGNIN_PROVIDER.
import { ApiError } from "./errors.ts";
import type { Env } from "./types.ts";

export interface VerifiedSession {
  /** Provider-scoped user id (e.g. JWT `sub`). */
  subject: string;
  /** The browser session's id at the provider, which its "session_ended" event names. */
  session?: string;
  /** Organization id when acting for a shared organization account. */
  orgId?: string;
  /** Organization role claim, if any. */
  orgRole?: string;
  /** Email address carried in the session, if any. */
  email?: string;
  /** Minutes since the person last proved who they are, when the session says. */
  signedInMinutesAgo?: number;
  /** Present when the token is an OAuth access token (RFC 9068) rather than a browser session. */
  oauth?: {
    clientId: string;
    aud?: string | string[];
    exp?: number;
  };
}

export type SignInWebhookEvent =
  | { kind: "email_updated"; eventId: string; subject: string; email: string }
  /** The person signed out of that browser session, or it was revoked or ran out. */
  | { kind: "session_ended"; eventId: string; session: string }
  | { kind: "deleted"; eventId: string; subject: string; rawType: string }
  | { kind: "ignored"; eventId: string };

export interface SignInProvider {
  readonly name: string;
  /** Whether this provider is configured to verify sessions in `env`. */
  isConfigured(env: Env): boolean;
  /** Verifies a bearer session/access JWT; returns null when invalid or not for this provider. */
  verifySession(token: string, env: Env, nowSec?: number): Promise<VerifiedSession | null>;
  /** Whether an organization role grants admin rights on the shared organization account. */
  isOrgAdminRole(role: string | undefined): boolean;
  /**
   * Verifies and parses an inbound lifecycle webhook from this provider.
   * Throws `provider_unavailable` when unconfigured, `unauthorized` on bad signature,
   * or `bad_request` on malformed JSON.
   */
  parseWebhook(req: Request, env: Env, nowSec?: number): Promise<SignInWebhookEvent>;
}

export const signInProviders = new Map<string, SignInProvider>();

export function registerSignInProvider(provider: SignInProvider): void {
  signInProviders.set(provider.name, provider);
}

/** Resolves the configured sign-in provider (`env.SIGNIN_PROVIDER`, default `"clerk"`). */
export function getSignInProvider(env: Pick<Env, "SIGNIN_PROVIDER">): SignInProvider {
  const name = env.SIGNIN_PROVIDER?.trim() || "clerk";
  const p = signInProviders.get(name);
  if (!p) throw new ApiError("provider_unavailable", `sign-in provider "${name}" is not registered`);
  return p;
}
