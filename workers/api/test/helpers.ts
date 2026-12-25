import { env, SELF } from "cloudflare:test";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { signClerkWebhook } from "../src/clerk.ts";
import { base64urlEncode, utf8 } from "@subetha/sdk/protocol";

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

export async function publish(topic: string, message: string, headers: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}/${topic}`, { method: "POST", body: message, headers });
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
