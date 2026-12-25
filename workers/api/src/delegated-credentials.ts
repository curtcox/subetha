// What every devicebasedauth.org credential subetha holds for an owner has in common, whatever it
// is for: topic transforms (transforms.ts), as_me endpoints and keyless FCM (as-me.ts), guarded
// voice (guarded-voice-creds.ts) and MCP command handlers (chat/commands.ts). Each keeps its rows
// in its own table with these columns; this is their enrollment, renewal, revocation and public
// view. The cryptography and the calls to devicebasedauth.org are transform-keys.ts.
import { ApiError } from "./errors.ts";
import {
  enrollmentRequest, newIdentity, pollEnrollment, renewCredential, revokeCredential, seal, startEnrollment, unseal, verifyCredential,
  type Access, type CredentialPayload, type TransformSecret,
} from "./transform-keys.ts";
import type { Env } from "./types.ts";

/** Credentials are renewed in their last week. */
export const RENEW_WITHIN_S = 7 * 86400;
const MAX_LIFETIME_DAYS = 30;
/** A provider link at devicebasedauth.org, by id. */
export const DBA_LINK_ID = /^lnk_[0-9A-Z]{16}$/;

/** The columns each table of credentials shares. */
export interface DelegatedRow {
  account_id: string; dba_account: string;
  state: string; jkt: string; sealed: string;
  enrollment_id: string | null; approval_url: string | null; enrollment_expires: number | null;
  cid: string | null; exp: number | null;
  last_error: string | null; created_at: number; updated_at: number;
}

/** What the owner sees of a credential: never its key, the poll token or the credential itself. */
export function delegatedView(row: DelegatedRow) {
  return {
    state: row.state,
    ...(row.state === "pending" ? { approval_url: row.approval_url, approval_expires_at: row.enrollment_expires } : {}),
    ...(row.cid ? { credential: { id: row.cid, expires_at: row.exp ? row.exp * 1000 : null } } : {}),
    ...(row.last_error ? { last_error: row.last_error } : {}), created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** `lifetime_days` in a setup request. */
export function lifetimeDays(value: unknown): number {
  const days = value ?? MAX_LIFETIME_DAYS;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_LIFETIME_DAYS) throw new ApiError("bad_request", `lifetime_days must be 1–${MAX_LIFETIME_DAYS}`);
  return days as number;
}

/** `budget_usd_per_month` in a setup request; `spends` says what the money is for. */
export function monthlyBudget(value: unknown, max: number, spends: string): number {
  if (typeof value !== "number" || !(value > 0) || value > max || Number(value.toFixed(6)) !== value) {
    throw new ApiError("bad_request", `budget_usd_per_month (${spends}) must be more than 0 and at most ${max}, in whole micro-dollars`);
  }
  return value;
}

/**
 * Makes a key and asks devicebasedauth.org to enroll it. Returns a pending row's `jkt`, `sealed`,
 * `enrollment_id`, `approval_url` and `enrollment_expires`, in that order, to bind to its insert.
 * `name` is what the secret is sealed for, `label` what the owner reads when approving.
 */
export async function beginEnrollment(env: Env, name: string, access: Access, dbaAccount: string, label: string) {
  const { jkt, secret } = await newIdentity();
  const enrollment = await startEnrollment(env, await enrollmentRequest(secret, access, dbaAccount, label));
  return [jkt, await seal(env, name, { ...secret, poll_url: enrollment.poll_url }), enrollment.id, enrollment.approval_url, enrollment.expires_at] as const;
}

/** An approved or renewed credential, checked and sealed, to store. */
export interface IssuedCredential { sealed: string; payload: CredentialPayload }

const issued = async (env: Env, name: string, secret: TransformSecret, credential: string, payload: CredentialPayload): Promise<IssuedCredential> =>
  ({ sealed: await seal(env, name, { private_jwk: secret.private_jwk, credential }), payload });

/** Polls a pending row's enrollment once. An approved credential must match the access asked for. */
export async function finishEnrollment(env: Env, name: string, row: DelegatedRow, access: Access): Promise<{ status: "pending" | "denied" | "expired" } | { status: "approved" } & IssuedCredential> {
  const secret = await unseal(env, name, row.sealed);
  const polled = await pollEnrollment(env, secret.poll_url!);
  if (polled.status !== "approved") return { status: polled.status };
  const payload = await verifyCredential(env, polled.credential!, { jkt: row.jkt, dbaAccount: row.dba_account, access });
  return { status: "approved", ...await issued(env, name, secret, polled.credential!, payload) };
}

/**
 * Renews an active row's credential. "refused": the owner must approve again; "mismatch": the new
 * credential isn't the one asked for; "failed": devicebasedauth.org couldn't answer, try later.
 */
export async function renewDelegated(env: Env, name: string, row: DelegatedRow, access: Access): Promise<{ status: "refused" | "failed" | "mismatch" } | { status: "renewed" } & IssuedCredential> {
  const secret = await unseal(env, name, row.sealed);
  const result = await renewCredential(env, secret, row.cid!);
  if (result.status !== "renewed") return { status: result.status };
  try {
    const payload = await verifyCredential(env, result.credential, { jkt: row.jkt, dbaAccount: row.dba_account, access }, { cid: row.cid!, exp: row.exp! });
    return { status: "renewed", ...await issued(env, name, secret, result.credential, payload) };
  } catch (e) {
    return { status: e instanceof ApiError && e.code === "provider_unavailable" ? "failed" : "mismatch" };
  }
}

/** Revokes a removed row's credential at devicebasedauth.org, if it had one (best effort). */
export async function revokeDelegated(env: Env, name: string, row: DelegatedRow): Promise<void> {
  if (row.cid) await unseal(env, name, row.sealed).then((s) => revokeCredential(env, s)).catch(() => false);
}
