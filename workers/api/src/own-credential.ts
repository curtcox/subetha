// What GET /v1/whoami says about the credential that asked: only about itself, never another one.
import { DBA_ACTIONS, DBA_NAMESPACE } from "./dba.ts";
import type { Principal } from "./types.ts";

export interface OwnCredential {
  kind: "token" | "dba" | "device" | "session";
  /** Token scopes, or the subetha:* actions a DBA grant holds on some resource. */
  scopes?: string[];
  /** When it stops working, in ms since the epoch; null when it never does; absent when the relay can't tell. */
  expires_at?: number | null;
}

export function ownCredential(p: Principal): OwnCredential {
  if (p.kind === "token") return { kind: "token", scopes: p.scopes, ...(p.expiresAt !== undefined ? { expires_at: p.expiresAt } : {}) };
  if (p.kind !== "device") return { kind: "session" };
  const dba = p.dba;
  if (!dba) return { kind: "device", ...(p.expiresAt !== undefined ? { expires_at: p.expiresAt } : {}) };
  // A chat bridge has no expiry of its own; its approval is checked on every request (chat/bridges.ts).
  const known = !dba.bridge;
  return { kind: "dba", scopes: DBA_ACTIONS.filter((a) => dba.holdsAny([a])).map((a) => `${DBA_NAMESPACE}:${a}`), ...(known ? { expires_at: dba.expiresAt } : {}) };
}
