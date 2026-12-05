// Types for the vendored JWT verifier, for the parts workers/api/src/dba.ts uses (link checks).
export function verifyJwt(
  jwt: string,
  jwks: { keys: JsonWebKey[] },
  options?: { issuer?: string; audience?: string | string[]; algs?: string[]; now?: number; skew?: number; maxLifetime?: number; typ?: string; requireExp?: boolean },
): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown> }>;
