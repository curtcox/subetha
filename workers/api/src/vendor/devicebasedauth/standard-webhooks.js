/**
 * Standard Webhooks (https://www.standardwebhooks.com) signing and verification (STATUS B17,
 * VX4(c)): HMAC-SHA256 over "<id>.<timestamp>.<body>", sent as `webhook-id`, `webhook-timestamp`
 * and `webhook-signature: v1,<base64>` (several space-separated during a secret rotation).
 * Anthropic and OpenAI sign their webhooks this way; DBA, subetha and MCP Events deliveries use the
 * same module so there is one implementation and one vector file (spec/vectors/standard-webhooks.json).
 */
const encoder = new TextEncoder();
const SECRET_PREFIX = 'whsec_';
export const STANDARD_WEBHOOK_TOLERANCE_S = 300;

function base64(bytes) {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary);
}

function secretBytes(secret) {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) throw new Error('secret must start with whsec_');
  let raw;
  try { raw = Uint8Array.from(atob(secret.slice(SECRET_PREFIX.length)), c => c.charCodeAt(0)); } catch { throw new Error('secret is not base64'); }
  if (raw.length < 24 || raw.length > 64) throw new Error('secret must be 24 to 64 bytes');
  return raw;
}

/** A new random secret, `whsec_` + base64 of 32 bytes. */
export function newWebhookSecret() { return SECRET_PREFIX + base64(crypto.getRandomValues(new Uint8Array(32))); }

async function hmac(secret, content) {
  const key = await crypto.subtle.importKey('raw', secretBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(content)));
}

/**
 * Sign one delivery. Returns the three headers to send.
 * @param {{ secret: string, id: string, timestamp: number, body: string }} input timestamp in seconds
 */
export async function signStandardWebhook({ secret, id, timestamp, body }) {
  if (typeof id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(id) || id.includes('.')) throw new Error('id must be 1-256 printable characters without "."');
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('timestamp must be whole seconds');
  if (typeof body !== 'string') throw new Error('body must be the exact string sent');
  const signature = base64(await hmac(secret, `${id}.${timestamp}.${body}`));
  return { 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}` };
}

function header(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name);
  const key = Object.keys(headers || {}).find(k => k.toLowerCase() === name);
  return key === undefined ? null : headers[key];
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Verify one delivery against any of `secrets` (old and new during a rotation). Returns
 * { ok: true, id, timestamp } or { ok: false, reason } with reason `missing_headers`,
 * `stale` (timestamp outside the tolerance either way) or `bad_signature`.
 * @param {Headers|object} headers the request headers
 * @param {string} body the raw request body, byte for byte
 * @param {string|string[]} secrets `whsec_…` secrets
 * @param {{ now?: number, tolerance?: number }} options seconds
 */
export async function verifyStandardWebhook(headers, body, secrets, { now = Math.floor(Date.now() / 1000), tolerance = STANDARD_WEBHOOK_TOLERANCE_S } = {}) {
  const id = header(headers, 'webhook-id'); const ts = header(headers, 'webhook-timestamp'); const sig = header(headers, 'webhook-signature');
  if (!id || !ts || !sig || typeof body !== 'string') return { ok: false, reason: 'missing_headers' };
  const timestamp = /^\d{1,12}$/.test(ts) ? Number(ts) : NaN;
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > tolerance) return { ok: false, reason: 'stale' };
  const offered = sig.split(' ').map(s => s.split(',')).filter(([v, value]) => v === 'v1' && value).map(([, value]) => value);
  for (const secret of [secrets].flat()) {
    const expected = await hmac(secret, `${id}.${timestamp}.${body}`);
    for (const value of offered) {
      let bytes;
      try { bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0)); } catch { continue; }
      if (sameBytes(bytes, expected)) return { ok: true, id, timestamp };
    }
  }
  return { ok: false, reason: 'bad_signature' };
}
