export const STANDARD_WEBHOOK_TOLERANCE_S: number;
export function newWebhookSecret(): string;
export function signStandardWebhook(input: { secret: string; id: string; timestamp: number; body: string }): Promise<Record<"webhook-id" | "webhook-timestamp" | "webhook-signature", string>>;
export function verifyStandardWebhook(headers: Headers | Record<string, string>, body: string, secrets: string | string[], options?: { now?: number; tolerance?: number }): Promise<{ ok: true; id: string; timestamp: number } | { ok: false; reason: "missing_headers" | "stale" | "bad_signature" }>;
