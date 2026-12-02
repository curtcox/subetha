// Types for the vendored credential verifier, for the parts workers/api/src/transform-keys.ts uses.
export interface VerifiedCredential { payload: Record<string, unknown> & { cid: string; acct: string; aud: string[]; exp: number; iat: number; grants: Array<Record<string, unknown>>; cnf?: { jkt?: string }; status: { status_list: { uri: string; idx: number } } } }
export interface CredentialVerifier {
  verify(credential: string, options?: { typ?: string }): Promise<VerifiedCredential>;
  isRevoked(payload: { status: { status_list: { uri: string; idx: number } } }): Promise<boolean>;
}
export function createVerifier(options: { issuer: string; audience: string; fetch?: (url: string, init?: RequestInit) => Promise<Response>; statusTtl?: number }): CredentialVerifier;
