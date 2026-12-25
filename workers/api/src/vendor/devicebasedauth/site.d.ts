// Types for the parts of the vendored @devicebasedauth/verify that subetha uses (site.js is the
// unmodified JavaScript; these declarations are ours).
export interface DbaPayload {
  iss: string; sub: string; acct: string; aud: string | string[]; cid: string; jti: string;
  iat: number; nbf?: number; exp: number;
  cnf?: { jkt: string };
  device?: { name?: string; [k: string]: unknown };
  grants: Array<{ actions?: string[]; resources?: string[]; [k: string]: unknown }>;
  status: { status_list: { idx: number; uri: string } };
  [k: string]: unknown;
}
export interface DbaProof { jti: string; jkt: string; iat: number; [k: string]: unknown }
export type SiteAuthResult =
  | { ok: false; status: number; code: string; message?: string; dba_account?: string }
  | {
      ok: true; userId: string; dbaAccount: string; deviceId: string; credentialId: string; kind: "device" | "access" | "connector";
      session: boolean; scopes: string[]; caveats: { spend_usd_per_month?: number };
      payload: DbaPayload; proof: DbaProof | null;
    };
export interface OnlineDecisionResult {
  allow: boolean;
  status: number;
  code?: string;
  message?: string;
  reasons?: string[];
  gate_request?: Record<string, unknown>;
  gates?: Array<{ by?: string; [k: string]: unknown }>;
  step_up?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface Verifier {
  /** The issuer's JWKS (cached; `force` refetches). */
  jwks(force?: boolean): Promise<{ keys: JsonWebKey[] }>;
  issuer: string;
  /** Verify a device credential for this audience, with revocation; throws VerificationError. */
  verify(credential: string): Promise<{ payload: DbaPayload }>;
  isRevoked(payload: { status: { status_list: { idx: number; uri: string } } }): Promise<boolean>;
  /** Offline grant evaluation for one action and optional resource. */
  decide(payload: DbaPayload, check: { action: string; resource?: string }, ctx?: { proof?: DbaProof | null; request?: Request }): { allow: boolean; online_required?: boolean; reasons?: string[][] };
  /** Online authorization decision (POST {issuer}/api/v1/authorize), billed to the audience owner. */
  verifyOnline(request: Request, check: { action: string; resource?: string; body_sha256?: string }): Promise<OnlineDecisionResult>;
  /** Verify a devicebasedauth.org webhook body (spec/events.md) and apply revocations. */
  handleEvent(body: string): Promise<{ ok: true; type: string; payload: Record<string, unknown>; duplicate: boolean } | { ok: false; status: number; code: string; message: string }>;
}
export interface SiteAuth {
  authenticate(request: Request): Promise<SiteAuthResult | null>;
  allows(result: SiteAuthResult, action: string, resource?: string): boolean;
  verifier: Verifier;
}
export function createSiteAuth(options: {
  audience: string; namespace: string; scopes: string[];
  linkedUser: (dbaAccount: string, ctx: { request: Request; payload: DbaPayload; kind: string }) => Promise<string | null>;
  issuer?: string; fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number; replay?: false; statusTtl?: number; jwksTtl?: number; failureBackoff?: number;
  /** Take connector tokens (spec/credential.md §6d): bearer at+jwt with svc "connector", kind "connector". */
  acceptConnectorTokens?: boolean;
  /** Audience-owner API key (scope authorize) for verifyOnline(). */
  online?: { apiKey: string };
}): SiteAuth;
export interface OidcState { state: string; nonce: string; verifier: string; sub?: string; confirmed_since?: number }
export function createOidcClient(options: {
  clientId: string; redirectUri: string; issuer?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>; now?: () => number;
}): {
  begin(options?: { scope?: string; account?: string; login_hint?: string; prompt?: string }): Promise<{ url: string; state: OidcState }>;
  finish(params: URLSearchParams | string, saved: OidcState): Promise<{ sub: string; acct?: string; [k: string]: unknown }>;
};
