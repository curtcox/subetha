/** Types for generate-site-event-keys.mjs (imported by its test). */
export function generateKeyring(kid?: string): Promise<[{ kid: string; jwk: { kty: string; crv: string; x: string; y: string; d: string } }]>;
