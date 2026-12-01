// Types for the vendored shared site-event envelope (device-based-auth spec/site-events.md).
import type { IssuerSigner } from "./issuer.js";
export const SITE_EVENT_TYP: "site-event+jwt";
export const SITE_EVENT_MAX_AGE: number;
export const SITE_EVENT_MAX_LENGTH: number;
export const SITE_EVENT_TYPES: readonly string[];
export interface SiteEventPayload { iss: string; acct: string; jti: string; iat: number; type: string; data: Record<string, unknown> }
export function validateSiteEventPayload(payload: unknown): string[];
export function signSiteEvent(payload: SiteEventPayload, signer: IssuerSigner): Promise<string>;
export function verifySiteEvent(jws: string, options: { jwks: { keys: JsonWebKey[] }; issuer: string; account: string; now?: number }): Promise<{ header: Record<string, unknown>; payload: SiteEventPayload }>;
