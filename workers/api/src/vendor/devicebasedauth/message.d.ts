// Types for the parts of the vendored message.js (device messages) that subetha uses (ours).
import type { DbaPayload } from "./site.js";
export interface DbaMessage { act: string; res?: string; to: string; via?: string; iat: number; exp: number; jti: string; body?: unknown; body_sha256?: string }
/** How long a message id must be remembered, in seconds. */
export const MESSAGE_REPLAY_TTL: number;
export function createMessage(options: { privateKey: CryptoKey; publicJwk: JsonWebKey; credential: string; act: string; to: string; res?: string; via?: string; body?: unknown; ttl?: number; now?: number; jti?: string }): Promise<string>;
/** Throws VerificationError (`code`) unless the credential's device signed it, it is addressed to one of `names`, and it is current. */
export function verifyMessage(jws: string, options: { credential: DbaPayload; names: string[]; now?: number }): Promise<{ header: Record<string, unknown>; payload: DbaMessage }>;
