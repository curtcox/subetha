// Types for the vendored JOSE helpers subetha's tests use.
export function b64u(input: Uint8Array | ArrayBuffer | string): string;
export function generateKeyPair(extractable?: boolean): Promise<CryptoKeyPair>;
export function exportPublicJwk(publicKey: CryptoKey): Promise<JsonWebKey>;
export function jwkThumbprint(jwk: JsonWebKey): Promise<string>;
export function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: CryptoKey): Promise<string>;
// Used by workers/api/src/transform-keys.ts (topic transform credentials).
export function unb64u(value: string): Uint8Array;
export function publicJwk(jwk: JsonWebKey): JsonWebKey;
export function importJwk(jwk: JsonWebKey, usage?: "sign" | "verify"): Promise<CryptoKey>;
export function decodeJws(jws: string, maxLength?: number): { header: Record<string, unknown>; payload: Record<string, unknown> };
