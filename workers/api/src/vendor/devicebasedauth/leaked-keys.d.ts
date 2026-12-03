// Types for the vendored leaked-key notice (device-based-auth spec/leaked-keys.md).
import type { IssuerSigner } from "./issuer.js";
export const LEAKED_KEYS_TYP: "leaked-keys+jwt";
export const LEAKED_KEYS_MAX_AGE: number;
export const LEAKED_KEYS_MAX: number;
export const LEAKED_KEYS_MAX_LENGTH: number;
export const LEAKED_KEY_LABELS: readonly ["true_positive", "false_positive"];
export interface LeakedKey { token: string; type: string; url?: string; source?: string }
export interface LeakedKeysPayload { iss: string; aud: string; jti: string; iat: number; keys: LeakedKey[] }
export function validateLeakedKeysPayload(payload: unknown): string[];
export function signLeakedKeys(payload: LeakedKeysPayload, signer: IssuerSigner): Promise<string>;
export function verifyLeakedKeys(jws: string, options: { jwks: { keys: JsonWebKey[] }; issuer: string; audience: string; now?: number }): Promise<{ header: Record<string, unknown>; payload: LeakedKeysPayload }>;
