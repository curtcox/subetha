// SubEtha client foundations: options, signers, errors and the HTTP plumbing (see client.ts).
import { base64urlEncode, utf8, signEnvelope, signRequestV2, verifyEnvelope, type DeviceKey, type Envelope, type RouteMode, type Transport, type WrappedKey } from "./protocol/index.ts";

export type TokenProvider = string | (() => string | null | undefined | Promise<string | null | undefined>);

/** What `registerPush` did: the endpoint (new or reused) and the topics it newly subscribed. */
export interface PushRegistration { endpointId: string; endpoint: Record<string, unknown>; addedTopics: string[] }

export interface ClientOptions {
  baseUrl?: string;
  /** Static bearer token or an async/sync provider (e.g. Clerk `() => getToken()` so short-lived JWTs stay fresh). */
  token?: TokenProvider;
  fetch?: typeof fetch;
  /** Sign every publish with this device key (spec §4). Shorthand for `signer: webCryptoSigner(deviceKey)`. */
  deviceKey?: DeviceKey;
  /**
   * Signs publishes and (with signRequests) requests as a device, in place of `deviceKey`. For
   * runtimes without WebCrypto Ed25519, e.g. React Native with the Rust core.
   */
  signer?: DeviceSigner;
  /** Checks envelope signatures for subscribe's `verify`/`requireSignature`. Default: WebCrypto Ed25519. */
  verifyEnvelope?: (env: Envelope) => boolean | Promise<boolean>;
  /** E2EE keys by topic (spec §5). Messages to these topics are encrypted, and received ones decrypted. */
  topicKeys?: Record<string, { kid: string; key: Uint8Array }>;
  WebSocket?: typeof WebSocket;
  /** Authenticate every request with a device signature (a signing key attached with attachDeviceKey). */
  signRequests?: boolean;
  /**
   * Authenticate every request as a devicebasedauth.org device: anything with
   * `headers(method, url)` returning its Authorization and DPoP headers, such as `new DBA()` from
   * https://devicebasedauth.org/sdk/dba.js after `dba.enroll(…)`. Not with signRequests.
   */
  dba?: DbaHeaders;
}

/** A devicebasedauth.org device: the Authorization and DPoP headers for one request. */
export interface DbaHeaders {
  headers(method: string, url: string): Promise<Record<string, string>>;
}

/** Opens wrapped topic keys (spec §5.1) addressed to `deviceId`; null when it can't. */
export interface KeyUnwrapper {
  deviceId: string;
  unwrap(w: WrappedKey): Uint8Array | null | Promise<Uint8Array | null>;
}

/** Wraps a topic key for a recipient device (spec §5.1). For runtimes without WebCrypto X25519. */
export interface KeyWrapper {
  wrap(key: Uint8Array, meta: { topic: string; kid: string; to: string }): WrappedKey | Promise<WrappedKey>;
}

export interface PublishOptions {
  title?: string;
  priority?: 1 | 2 | 3 | 4 | 5;
  tags?: string[];
  click?: string;
  icon?: string;
  actions?: Envelope["actions"];
  attachment?: Envelope["attachment"];
  contentType?: Envelope["content_type"];
  expires?: number;
  hops?: number;
  route?: { mode?: RouteMode; maxCostUsd?: number; deny?: Transport[]; allow?: Transport[]; deadlineS?: number };
  idempotencyKey?: string;
  sign?: boolean;
  encrypt?: boolean;
}

export interface Estimate { dry_run: true; estimate_usd_micros: number; plan: unknown[]; message: Envelope }

export interface SubscribeOptions {
  since?: string;
  priority?: number[];
  /** Only messages carrying every one of these tags. */
  tags?: string[];
  /** Only messages carrying at least one of these tags (up to 32). */
  tagsAny?: string[];
  /** "auto" picks WebSocket when available, else a JSON stream; "poll" polls every pollIntervalMs. */
  transport?: "auto" | "ws" | "stream" | "poll";
  pollIntervalMs?: number;
  /** Ack every received message (enables escalation to stop). Default true. */
  autoAck?: boolean;
  /** Drop messages whose signatures fail; unsigned messages pass unless requireSignature. */
  verify?: boolean;
  requireSignature?: boolean;
  /** Deliver envelopes exactly as the relay sent them (no decryption), e.g. to forward them. */
  raw?: boolean;
  onOpen?: () => void;
  onError?: (e: Error) => void;
  signal?: AbortSignal;
}

export interface Subscription { close(): void; readonly closed: boolean }

/**
 * X-Device-* headers for a device-signed request (spec §8.1, `subetha-req-v2`). Pass the headers
 * the request will carry: content and routing headers must be signed.
 */
/**
 * Signs as a device: envelopes (spec §4) and requests (spec §8.1). `webCryptoSigner(key)` is
 * what `deviceKey` uses; React Native passes one backed by the Rust core (`coreSigner`).
 */
export interface DeviceSigner {
  readonly deviceId: string;
  /** A copy of `env` (which carries id and time) with `sender` and `sig` set. */
  signEnvelope(env: Envelope): Envelope | Promise<Envelope>;
  /** The X-Device-* headers for a request that carries `headers` (see signRequest). */
  signRequest(method: string, url: string, body: Uint8Array, headers: Iterable<[string, string]>, nowSec: number): Record<string, string> | Promise<Record<string, string>>;
}

/** A DeviceSigner over WebCrypto Ed25519. */
export function webCryptoSigner(key: DeviceKey): DeviceSigner {
  return {
    deviceId: key.deviceId,
    signEnvelope: (env) => signEnvelope(env, key),
    signRequest: (method, url, body, headers, nowSec) => signRequestV2(key, method, url, body, headers, nowSec),
  };
}

export function signRequest(key: DeviceKey, method: string, url: string, body: Uint8Array, headers: Record<string, string> | Iterable<[string, string]> = {}, nowSec = Math.floor(Date.now() / 1000)): Promise<Record<string, string>> {
  return signRequestV2(key, method, url, body, headers, nowSec);
}

function headersEntries(h: Headers): [string, string][] {
  const out: [string, string][] = [];
  h.forEach((v: string, k: string) => out.push([k, v]));
  return out;
}

function bodyBytes(body: RequestInit["body"]): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string") return utf8.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error("signed requests need a string or byte body");
}

/** Proof of key possession for POST /v1/devices/dba (attaching a signing key). */
export async function enrollmentProof(key: DeviceKey, nowSec = Math.floor(Date.now() / 1000)): Promise<{ device_id: string; time: number; proof: string }> {
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, utf8.encode(`subetha-enroll-v1\n${key.deviceId}\n${nowSec}`) as BufferSource));
  return { device_id: key.deviceId, time: nowSec, proof: base64urlEncode(sig) };
}

/** A global topic name, like `doorbell` (spec §1.2.1). The fields after `yours` are its owner's only. */
export interface TopicName {
  name: string; status: "available" | "for_sale" | "taken" | "reserved"; price_usd_micros?: number; yours?: boolean;
  bought_at?: number | null; paid_usd_micros?: number | null; ask_usd_micros?: number | null;
}

export class SubEthaError extends Error {
  readonly code: string;
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.message ?? body.error ?? `HTTP ${status}`));
    this.code = String(body.error ?? "http_error");
    this.status = status;
    this.body = body;
  }
}

export const topicPath = (topics: string | string[]) => (Array.isArray(topics) ? topics : [topics]).map((t) => t.split("/").map(encodeURIComponent).join("/")).join(",");

/** A response's text as JSON; other text becomes the `message`, and none is {}. */
export const answerBody = (text: string) => { try { return text ? JSON.parse(text) : {}; } catch { return { message: text }; } };

/** What the relay answered, or the SubEthaError it refused with. */
export async function answered<T>(r: Response): Promise<T> {
  const data = answerBody(await r.text());
  if (!r.ok) throw new SubEthaError(r.status, data);
  return data as T;
}

/** The client's credentials and HTTP plumbing; SubEtha (client.ts) builds on it. */
export class SubEthaBase {
  readonly baseUrl: string;
  protected readonly token?: TokenProvider;
  protected f: typeof fetch;
  /** fetch without this client's credentials, for what the relay tells anyone. */
  protected readonly publicFetch: typeof fetch;
  protected readonly signer?: DeviceSigner;
  protected readonly deviceKey?: DeviceKey;
  protected readonly verify: (env: Envelope) => boolean | Promise<boolean>;
  protected readonly topicKeys: Record<string, { kid: string; key: Uint8Array }>;
  protected readonly WS?: typeof WebSocket;
  protected readonly signRequests: boolean;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://subetha.us").replace(/\/+$/, "");
    this.token = opts.token;
    this.f = opts.fetch ?? ((...a) => fetch(...a));
    this.publicFetch = this.f;
    this.signer = opts.signer ?? (opts.deviceKey ? webCryptoSigner(opts.deviceKey) : undefined);
    this.deviceKey = opts.deviceKey;
    this.verify = opts.verifyEnvelope ?? ((env) => verifyEnvelope(env));
    this.topicKeys = opts.topicKeys ?? {};
    this.WS = opts.WebSocket ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    this.signRequests = !!opts.signRequests;
    if (this.signRequests && !this.signer) throw new Error("signRequests needs a deviceKey or signer");
    if (this.signRequests && opts.dba) throw new Error("use either signRequests or dba, not both");
    if (opts.dba) {
      const dba = opts.dba;
      const inner = this.f;
      this.f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        const headers = new Headers(init.headers);
        headers.delete("authorization");
        for (const [k, v] of Object.entries(await dba.headers(init.method ?? "GET", url))) headers.set(k, v);
        return inner(input, { ...init, headers });
      }) as typeof fetch;
    }
    if (this.signRequests) {
      const inner = this.f;
      this.f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        const body = bodyBytes(init.body);
        const headers = new Headers(init.headers);
        headers.delete("authorization");
        // fetch adds text/plain for string bodies; set it here so it's signed.
        if (typeof init.body === "string" && !headers.has("content-type")) headers.set("content-type", "text/plain;charset=UTF-8");
        const signed = await this.signer!.signRequest(init.method ?? "GET", url, body, [...headersEntries(headers)], Math.floor(Date.now() / 1000));
        for (const [k, v] of Object.entries(signed)) headers.set(k, v);
        return inner(input, { ...init, headers });
      }) as typeof fetch;
    }
  }

  private async resolveToken(): Promise<string | undefined> {
    if (!this.token) return undefined;
    const t = typeof this.token === "function" ? await this.token() : this.token;
    return t || undefined;
  }

  protected async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const t = await this.resolveToken();
    return { ...(t ? { authorization: `Bearer ${t}` } : {}), ...extra };
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.f(`${this.baseUrl}${path}`, {
      method,
      headers: await this.headers(body !== undefined ? { "content-type": "application/json", ...headers } : headers),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return answered<T>(r);
  }

  /** Like request(), but sends raw bytes (an upload) instead of JSON. */
  async requestBytes<T = unknown>(method: string, path: string, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.f(`${this.baseUrl}${path}`, { method, headers: await this.headers({ "content-type": "application/octet-stream", ...headers }), body: bytes as BodyInit });
    return answered<T>(r);
  }
}
