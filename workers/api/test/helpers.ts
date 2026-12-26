import { env, SELF } from "cloudflare:test";
import { vi } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { signClerkWebhook } from "../src/clerk.ts";
import { base64urlEncode, utf8, type Envelope } from "@subetha/sdk/protocol";

export const BASE = "https://subetha.test";

/** A SKU's standard price in µ$, so caps in tests follow the price list. */
export const price = (sku: string) => actionPriceMicros(prices as unknown as PriceTable, sku);

export async function bootstrap(handle: string, creditUsd = 1): Promise<{ account_id: string; token: string; handle: string }> {
  const r = await SELF.fetch(`${BASE}/v1/dev/bootstrap`, { method: "POST", body: JSON.stringify({ secret: "test-secret", handle, credit_usd: creditUsd }) });
  if (r.status !== 201) throw new Error(`bootstrap failed: ${r.status} ${await r.text()}`);
  return r.json();
}

export function auth(token: string, extra: Record<string, string> = {}) {
  return { authorization: `Bearer ${token}`, ...extra };
}

export type Json = Record<string, any>;

let anonymous = 0;
/**
 * Calls the relay as `token`, or as nobody, with a JSON body (a string is sent as it is). Requests
 * without a token are rate limited by address, so each gets its own. Redirects aren't followed, and a body
 * that isn't JSON reads as {}.
 */
export async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json; text: string; headers: Headers }> {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json", ...(token ? auth(token) : { "cf-connecting-ip": `203.0.113.${(anonymous++ % 250) + 1}` }), ...headers };
  const r = await SELF.fetch(path.startsWith("http") ? path : `${BASE}${path}`, { method, redirect: "manual", headers: h, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, headers: r.headers };
}

export async function json<T = Record<string, unknown>>(r: Response): Promise<T> {
  return (await r.json()) as T;
}

/** Retries `fn` until its expectations hold: for work the relay does after it answers. */
export const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 5000, interval: 25 });

/** Stands in for every host but the relay (undo with vi.unstubAllGlobals), and records what was sent to them. */
export function stubOutbound(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(BASE)) return realFetch(input, init);
    const sent = input instanceof Request ? { method: input.method, headers: Object.fromEntries(input.headers), body: await input.text() } : init;
    calls.push({ url, init: sent });
    return answer(url, sent);
  });
  return calls;
}

/** Twilio takes every text and call: one segment each. */
export const stubTwilio = () => stubOutbound(() => new Response(JSON.stringify({ sid: "SM1", num_segments: "1" }), { status: 201 }));

export async function publish(topic: string, message: string, headers: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}/${topic}`, { method: "POST", body: message, headers });
}

/** What a topic has cached, oldest first, or no messages when the read is refused. */
export async function poll(token: string, topic: string): Promise<{ status: number; messages: Envelope[] }> {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  const text = await r.text();
  return { status: r.status, messages: r.ok ? text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope) : [] };
}

export async function balance(token: string): Promise<number> {
  const r = await SELF.fetch(`${BASE}/v1/balance`, { headers: auth(token) });
  return ((await r.json()) as { available_usd_micros: number }).available_usd_micros;
}

export async function clerkJwt(sub: string, opts: { exp?: number; iss?: string; typ?: string; claims?: Record<string, unknown> } = {}): Promise<string> {
  const jwk = JSON.parse((env as unknown as { TEST_CLERK_PRIVATE_JWK: string }).TEST_CLERK_PRIVATE_JWK);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const enc = (o: unknown) => base64urlEncode(utf8.encode(JSON.stringify(o)));
  const head = enc({ alg: "RS256", kid: "test-kid", typ: opts.typ ?? "JWT" });
  const body = enc({ sub, iss: opts.iss ?? "https://clerk.test", exp: opts.exp ?? Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...opts.claims });
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8.encode(`${head}.${body}`)));
  return `${head}.${body}.${base64urlEncode(sig)}`;
}

export async function readUntil(stream: ReadableStream<Uint8Array>, predicate: (text: string) => boolean, timeoutMs = 3000): Promise<string> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (!predicate(text)) {
      if (Date.now() > deadline) throw new Error(`timeout; got: ${text}`);
      const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((res) => setTimeout(() => res({ done: true, value: undefined }), deadline - Date.now()))]);
      if (r.done) break;
      text += r.value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text;
}

/**
 * Where `value` breaks `schema`: the JSON Schema keywords /mcp's output schemas use (type,
 * properties, required, items, const). MCP client SDKs fail a call whose structuredContent breaks
 * its tool's outputSchema; ajv can't run in workerd (it compiles with new Function).
 */
export function schemaProblems(schema: Record<string, any>, value: unknown, at = "$"): string[] {
  const types: string[] = schema.type === undefined ? [] : [schema.type].flat();
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (types.length && !types.some((t) => t === kind || (t === "number" && kind === "integer"))) return [`${at}: ${kind}, not ${types.join("|")}`];
  if ("const" in schema && value !== schema.const) return [`${at}: not ${JSON.stringify(schema.const)}`];
  const out: string[] = [];
  if (kind === "object") {
    const o = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in o)) out.push(`${at}.${k}: missing`);
    for (const [k, s] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, any>>)) if (k in o) out.push(...schemaProblems(s, o[k], `${at}.${k}`));
  }
  if (kind === "array" && schema.items) (value as unknown[]).forEach((v, i) => out.push(...schemaProblems(schema.items, v, `${at}[${i}]`)));
  return out;
}

/** Fails the test if a successful tool result's structuredContent breaks the tool's outputSchema. */
export async function expectConforms(name: string, result: { isError?: boolean; structuredContent?: unknown }) {
  if (result.isError) return;
  const { OUTPUT_SCHEMAS, COMMAND_OUTPUT } = await import("../src/mcp-schemas.ts");
  const schema = name.startsWith("cmd__") ? COMMAND_OUTPUT : OUTPUT_SCHEMAS[name];
  if (!schema) throw new Error(`${name} has no outputSchema`);
  const problems = schemaProblems(schema, result.structuredContent);
  if (problems.length) throw new Error(`${name}'s structuredContent breaks its outputSchema: ${problems.join("; ")}`);
}

/** Gives an account a Google or GitHub sign-in, as if its owner had added it in the console. */
export async function addSignin(accountId: string, signinId: string): Promise<void> {
  await (env as unknown as { DB: D1Database }).DB.prepare("INSERT INTO account_signins (signin_id, account_id, added_at) VALUES (?, ?, ?)").bind(signinId, accountId, Date.now()).run();
}

export const CLERK_HOOK_SECRET = "whsec_dGVzdC1jbGVyay13ZWJob29rLXNlY3JldA==";
/** Sends the sign-in provider's webhook, signed as Clerk signs it. */
export async function postClerkHook(body: unknown, opts: { id?: string; ts?: string; sig?: string } = {}) {
  const payload = JSON.stringify(body);
  const id = opts.id ?? `msg_${Math.random().toString(36).slice(2, 12)}`;
  const ts = opts.ts ?? String(Math.floor(Date.now() / 1000));
  const sig = opts.sig ?? (await signClerkWebhook(payload, CLERK_HOOK_SECRET, id, ts));
  return SELF.fetch(`${BASE}/v1/hooks/clerk`, {
    method: "POST",
    headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": ts, "svix-signature": sig },
    body: payload,
  });
}
