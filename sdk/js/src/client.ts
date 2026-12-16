// SubEtha client: publish / subscribe over whatever works. Dependency-free; runs in browsers,
// Node ≥ 18, Deno, Bun, and Workers.
import {
  base64urlEncode, decryptEnvelope, Deduper, utf8, encryptEnvelope, signEnvelope, signRequestV2, ulid, unwrapTopicKey, verifyEnvelope, wrapTopicKey,
  type DeviceKey, type Envelope, type RouteMode, type Transport, type WrappedKey,
} from "./protocol/index.ts";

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

const topicPath = (topics: string | string[]) => (Array.isArray(topics) ? topics : [topics]).map((t) => t.split("/").map(encodeURIComponent).join("/")).join(",");

export class SubEtha {
  readonly baseUrl: string;
  private readonly token?: TokenProvider;
  private f: typeof fetch;
  private readonly signer?: DeviceSigner;
  private readonly deviceKey?: DeviceKey;
  private readonly verify: (env: Envelope) => boolean | Promise<boolean>;
  private readonly topicKeys: Record<string, { kid: string; key: Uint8Array }>;
  private readonly WS?: typeof WebSocket;
  private readonly signRequests: boolean;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://subetha.us").replace(/\/+$/, "");
    this.token = opts.token;
    this.f = opts.fetch ?? ((...a) => fetch(...a));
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

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const t = await this.resolveToken();
    return { ...(t ? { authorization: `Bearer ${t}` } : {}), ...extra };
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.f(`${this.baseUrl}${path}`, {
      method,
      headers: await this.headers(body !== undefined ? { "content-type": "application/json", ...headers } : headers),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as T;
  }

  /** Like request(), but sends raw bytes (an upload) instead of JSON. */
  async requestBytes<T = unknown>(method: string, path: string, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.f(`${this.baseUrl}${path}`, { method, headers: await this.headers({ "content-type": "application/octet-stream", ...headers }), body: bytes as BodyInit });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as T;
  }

  /** Build the envelope that publish() would send (signed/encrypted as configured). */
  async buildEnvelope(topic: string, message: string, o: PublishOptions = {}): Promise<Envelope> {
    let env: Envelope = { topic, message };
    if (o.title !== undefined) env.title = o.title;
    if (o.priority !== undefined && o.priority !== 3) env.priority = o.priority;
    if (o.tags?.length) env.tags = o.tags;
    if (o.click) env.click = o.click;
    if (o.icon) env.icon = o.icon;
    if (o.actions) env.actions = o.actions;
    if (o.attachment) env.attachment = o.attachment;
    if (o.contentType) env.content_type = o.contentType;
    if (o.expires) env.expires = o.expires;
    if (o.hops !== undefined) env.hops = o.hops;
    if (o.route) {
      env.route = {};
      if (o.route.mode) env.route.mode = o.route.mode;
      if (o.route.maxCostUsd !== undefined) env.route.max_cost_usd_micros = Math.floor(o.route.maxCostUsd * 1e6);
      if (o.route.deny) env.route.deny = o.route.deny;
      if (o.route.allow) env.route.allow = o.route.allow;
      if (o.route.deadlineS) env.route.deadline_s = o.route.deadlineS;
    }
    const tk = this.topicKeys[topic];
    const sign = o.sign ?? !!this.signer;
    const encrypt = o.encrypt ?? !!tk;
    if (sign || encrypt) {
      env.id = ulid();
      env.time = Math.floor(Date.now() / 1000);
    }
    if (encrypt) {
      if (!tk) throw new Error(`no E2EE key for ${topic}`);
      env = await encryptEnvelope(env, tk.key, tk.kid);
    }
    if (sign) {
      if (!this.signer) throw new Error("sign requested but no deviceKey or signer configured");
      env = await this.signer.signEnvelope(env);
    }
    return env;
  }

  /** Publish a message. Returns the stored envelope (as the relay saw it). */
  async publish(topic: string, message: string, o: PublishOptions = {}): Promise<Envelope> {
    const env = await this.buildEnvelope(topic, message, o);
    return this.request<Envelope>("POST", "/", env, o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {});
  }

  /**
   * Publish an envelope exactly as given: one built elsewhere, or received over an edge link and
   * forwarded (signatures and E2EE stay intact; the relay drops it as a duplicate by id).
   */
  async publishEnvelope(env: Envelope, o: { idempotencyKey?: string } = {}): Promise<Envelope> {
    const { event: _event, ...rest } = env;
    return this.request<Envelope>("POST", "/", rest, o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {});
  }

  /** Dry run: route plan and cost estimate, nothing delivered (charged as one API request). */
  async estimate(topic: string, message: string, o: PublishOptions = {}): Promise<Estimate> {
    const env = await this.buildEnvelope(topic, message, o);
    return this.request<Estimate>("POST", "/", env, { "x-dry-run": "1" });
  }

  private async fileHeaders(file: { name: string; type?: string }, o: PublishOptions & { message?: string } = {}, extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const h: Record<string, string> = { "content-type": file.type || "application/octet-stream", "x-filename": file.name, ...extra };
    if (o.message) h["x-message"] = o.message;
    if (o.title) h["x-title"] = o.title;
    if (o.priority !== undefined && o.priority !== 3) h["x-priority"] = String(o.priority);
    if (o.tags?.length) h["x-tags"] = o.tags.join(",");
    if (o.click) h["x-click"] = o.click;
    if (o.icon) h["x-icon"] = o.icon;
    if (o.actions?.length) h["x-actions"] = JSON.stringify(o.actions);
    if (o.contentType === "text/markdown") h["x-markdown"] = "1";
    if (o.expires) h["x-expires"] = String(o.expires);
    if (o.route?.mode) h["x-route-mode"] = o.route.mode;
    if (o.route?.maxCostUsd !== undefined) h["x-max-cost"] = String(o.route.maxCostUsd);
    if (o.route?.deny?.length) h["x-deny"] = o.route.deny.join(",");
    if (o.route?.allow?.length) h["x-allow"] = o.route.allow.join(",");
    if (o.route?.deadlineS) h["x-deadline"] = String(o.route.deadlineS);
    if (o.idempotencyKey) h["idempotency-key"] = o.idempotencyKey;
    return this.headers(h);
  }

  /** Publish a message with a file attachment uploaded to R2 (PUT /<topic> with X-Filename). */
  async publishFile(topic: string, file: { name: string; bytes: Uint8Array; type?: string }, o: PublishOptions & { message?: string } = {}): Promise<Envelope> {
    const r = await this.f(`${this.baseUrl}/${topicPath(topic)}`, {
      method: "PUT",
      headers: await this.fileHeaders(file, o),
      body: file.bytes as BodyInit,
    });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as Envelope;
  }

  /** Dry run for a file-attachment publish (includes upload + storage + MMS pricing if applicable). */
  async estimateFile(topic: string, file: { name: string; bytes: Uint8Array; type?: string }, o: PublishOptions & { message?: string } = {}): Promise<Estimate> {
    const r = await this.f(`${this.baseUrl}/${topicPath(topic)}`, {
      method: "PUT",
      headers: await this.fileHeaders(file, o, { "x-dry-run": "1" }),
      body: file.bytes as BodyInit,
    });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as Estimate;
  }

  private query(o: { since?: string; priority?: number[]; tags?: string[]; tagsAny?: string[]; poll?: boolean; id?: string }): string {
    const q = new URLSearchParams();
    if (o.poll) q.set("poll", "1");
    if (o.since) q.set("since", o.since);
    if (o.id) q.set("id", o.id);
    if (o.priority?.length) q.set("priority", o.priority.join(","));
    if (o.tags?.length) q.set("tags", o.tags.join(","));
    if (o.tagsAny?.length) q.set("tags_any", o.tagsAny.join(","));
    const s = q.toString();
    return s ? `?${s}` : "";
  }

  /** Cached messages (since defaults to "all"). */
  async poll(topics: string | string[], o: { since?: string; priority?: number[]; tags?: string[]; tagsAny?: string[]; id?: string } = {}): Promise<Envelope[]> {
    const r = await this.f(`${this.baseUrl}/${topicPath(topics)}/json${this.query({ ...o, since: o.id ? undefined : o.since ?? "all", poll: true })}`, { headers: await this.headers() });
    const text = await r.text();
    if (!r.ok) throw new SubEthaError(r.status, (() => { try { return JSON.parse(text); } catch { return { message: text }; } })());
    const out: Envelope[] = [];
    for (const line of text.split("\n")) if (line.trim()) out.push(await this.receive(JSON.parse(line)));
    return out;
  }

  private async receive(env: Envelope): Promise<Envelope> {
    if (env.enc && this.topicKeys[env.topic]) {
      const dec = await decryptEnvelope(env, this.topicKeys[env.topic]!.key);
      if (dec) return dec;
    }
    return env;
  }

  /** One cached message by id, or null if it's unknown or expired. Decrypted like `poll`. */
  async fetchMessage(topic: string, id: string): Promise<Envelope | null> {
    return (await this.poll(topic, { id }))[0] ?? null;
  }

  /**
   * The SubEtha envelope in a push's data, as sent (maybe trimmed, maybe encrypted), or null if
   * it isn't a SubEtha push. Takes FCM data (`subetha` as a JSON string), an APNs payload
   * (`subetha` as an object; in Expo, `notification.request.content.data`), or a Web Push
   * payload (the envelope itself).
   */
  static pushEnvelope(data: unknown): Envelope | null {
    if (!data || typeof data !== "object") return null;
    let raw: unknown = "subetha" in data ? (data as { subetha: unknown }).subetha : data;
    if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { return null; } }
    return raw && typeof raw === "object" && typeof (raw as Envelope).topic === "string" ? (raw as Envelope) : null;
  }

  /**
   * The whole message behind a push: `pushEnvelope(data)`, fetched in full when the push was
   * trimmed (`truncated: true`) or encrypted, and decrypted with `topicKeys`. Null if it isn't a
   * SubEtha push. Ack it with `ack(topic, id, "apns")` (or "fcm", "webpush") once seen.
   */
  async pushMessage(data: unknown): Promise<Envelope | null> {
    const m = SubEtha.pushEnvelope(data);
    if (!m) return null;
    if ((m.truncated || m.enc) && m.id) {
      const full = await this.fetchMessage(m.topic, m.id);
      if (full) return full;
    }
    return this.receive(m);
  }

  async ack(topic: string, id: string, via = "http"): Promise<void> {
    await this.request("POST", "/v1/ack", { topic, id, via });
  }

  /**
   * Subscribe with automatic reconnect (resuming from the last id), dedupe across transports,
   * decryption, optional signature checks, and acks.
   */
  subscribe(topics: string | string[], onMessage: (m: Envelope) => void | Promise<void>, o: SubscribeOptions = {}): Subscription {
    const dedupe = new Deduper();
    let since = o.since;
    let closed = false;
    let ws: WebSocket | null = null;
    let abort: AbortController | null = null;
    let backoff = 500;
    const list = Array.isArray(topics) ? topics : [topics];
    const autoMode = o.transport === undefined || o.transport === "auto";
    let mode: "ws" | "stream" | "poll" = autoMode ? (this.WS && list.length === 1 && !this.signRequests ? "ws" : "stream") : (o.transport as "ws" | "stream" | "poll");
    let wsFailuresWithoutOpen = 0;

    const deliver = async (raw: Envelope) => {
      if (raw.event && raw.event !== "message") {
        if (raw.event === "open") { backoff = 500; wsFailuresWithoutOpen = 0; o.onOpen?.(); }
        return;
      }
      if (!dedupe.accept(raw)) return;
      if (raw.id) since = raw.id;
      if (o.verify || o.requireSignature) {
        if (raw.sig ? !(await this.verify(raw)) : o.requireSignature) return;
      }
      const m = o.raw ? raw : await this.receive(raw);
      await onMessage(m);
      if (o.autoAck !== false && m.id) {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ event: "ack", id: m.id }));
        else this.ack(m.topic, m.id, mode).catch(() => {});
      }
    };

    const fail = (e: unknown) => {
      if (closed) return;
      o.onError?.(e instanceof Error ? e : new Error(String(e)));
      setTimeout(run, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    };

    const run = async () => {
      if (closed) return;
      const q = this.query({ since, priority: o.priority, tags: o.tags, tagsAny: o.tagsAny });
      if (mode === "ws") {
        try {
          const url = new URL(`${this.baseUrl}/${topicPath(list)}/ws${q}`);
          url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
          const t = typeof this.token === "function" ? (await this.token()) || undefined : this.token;
          if (t) url.searchParams.set("auth", btoa(`Bearer ${t}`).replace(/=+$/, ""));
          if (closed) return;
          ws = new this.WS!(url.toString());
          let opened = false;
          ws.addEventListener("open", () => { opened = true; });
          ws.addEventListener("message", (e: MessageEvent) => void deliver(JSON.parse(String(e.data))).catch((err) => o.onError?.(err)));
          ws.addEventListener("close", () => {
            ws = null;
            if (closed) return;
            if (autoMode && !opened && ++wsFailuresWithoutOpen >= 2) {
              mode = "stream";
              backoff = 500;
            }
            fail(new Error("websocket closed"));
          });
          ws.addEventListener("error", () => {});
        } catch (e) {
          if (autoMode) mode = "stream";
          fail(e);
        }
        return;
      }
      if (mode === "poll") {
        try {
          for (const m of await this.poll(list, { since: since ?? "all", priority: o.priority, tags: o.tags, tagsAny: o.tagsAny })) await deliver(m);
          since ??= String(Math.floor(Date.now() / 1000));
          setTimeout(run, o.pollIntervalMs ?? 5000);
        } catch (e) {
          fail(e);
        }
        return;
      }
      abort = new AbortController();
      try {
        const r = await this.f(`${this.baseUrl}/${topicPath(list)}/json${q}`, { headers: await this.headers(), signal: abort.signal });
        if (!r.ok || !r.body) throw new SubEthaError(r.status, (await r.json().catch(() => ({}))) as Record<string, unknown>);
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += value;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) await deliver(JSON.parse(line));
          }
        }
        fail(new Error("stream ended"));
      } catch (e) {
        if (!closed) fail(e);
      }
    };

    o.signal?.addEventListener("abort", () => sub.close());
    void run();
    const sub: Subscription = {
      close() {
        closed = true;
        ws?.close();
        abort?.abort();
      },
      get closed() { return closed; },
    };
    return sub;
  }

  // ---- control plane ----
  account() { return this.request<{ id: string; handle: string | null; email?: string | null; balance_usd_micros: number; reserved_usd_micros?: number; tier: string; topup_url?: string; dba_linked?: boolean; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null; oauth_daily_cap_micros?: number | null; paused?: boolean; telephony_countries?: string[]; telephony_circuit?: string | null }>("GET", "/v1/account"); }
  updateAccount(body: { handle?: string; paused?: boolean; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; oauth_daily_cap_micros?: number | null; daily_cap_usd?: number | null; monthly_cap_usd?: number | null; oauth_daily_cap_usd?: number | null; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null; telephony_countries?: string[] }) {
    const { daily_cap_usd, monthly_cap_usd, oauth_daily_cap_usd, ...rest } = body;
    const payload: Record<string, unknown> = { ...rest };
    if (daily_cap_usd !== undefined && payload.daily_cap_micros === undefined) payload.daily_cap_micros = daily_cap_usd === null ? null : Math.round(daily_cap_usd * 1e6);
    if (monthly_cap_usd !== undefined && payload.monthly_cap_micros === undefined) payload.monthly_cap_micros = monthly_cap_usd === null ? null : Math.round(monthly_cap_usd * 1e6);
    if (oauth_daily_cap_usd !== undefined && payload.oauth_daily_cap_micros === undefined) payload.oauth_daily_cap_micros = oauth_daily_cap_usd === null ? null : Math.round(oauth_daily_cap_usd * 1e6);
    return this.request<Record<string, unknown>>("PATCH", "/v1/account", payload);
  }
  balance() { return this.request<{ available_usd_micros: number; reserved_usd_micros: number }>("GET", "/v1/balance"); }
  ledger(after = 0, limit = 100) { return this.request<{ entries: unknown[] }>("GET", `/v1/ledger?after=${after}&limit=${limit}`); }
  usage(days = 30) { return this.request<Record<string, unknown>>("GET", `/v1/usage?days=${days}`); }
  audit(limit = 50, before?: number) { return this.request<{ entries: Record<string, unknown>[]; next_before?: number | null }>("GET", `/v1/audit?limit=${limit}${before ? `&before=${before}` : ""}`); }
  /** Free self-serve JSON export of the whole account (requires an admin credential). */
  exportAccount() { return this.request<Record<string, unknown>>("GET", "/v1/export"); }
  /**
   * Wraps a topic key for each device (spec §5.1) and uploads the wrapped keys (PUT /v1/keys).
   * The relay stores them but can't read them. Needs an admin token for a topic you own.
   * Pass `wrapper` where WebCrypto X25519 is missing (React Native: `coreKeyWrapper`).
   */
  async shareTopicKey(topic: string, kid: string, key: Uint8Array, deviceIds: string[], o: { wrapper?: KeyWrapper } = {}): Promise<{ stored: number }> {
    const wrap = o.wrapper ? (to: string) => o.wrapper!.wrap(key, { topic, kid, to }) : (to: string) => wrapTopicKey(key, { topic, kid, to });
    const wrapped = await Promise.all(deviceIds.map(wrap));
    let stored = 0;
    for (let i = 0; i < wrapped.length; i += 100) {
      stored += (await this.request<{ stored: number }>("PUT", "/v1/keys", { keys: wrapped.slice(i, i + 100) })).stored;
    }
    return { stored };
  }

  /**
   * Uses `key` (32 bytes, id `kid`) for a topic's E2EE from now on: publishes are encrypted with it
   * and received messages under it are decrypted. `null` forgets the topic's key.
   */
  setTopicKey(topic: string, key: { kid: string; key: Uint8Array } | null): void {
    if (!key) { delete this.topicKeys[topic]; return; }
    if (key.key.length !== 32) throw new Error("topic key must be 32 bytes");
    this.topicKeys[topic] = { kid: key.kid, key: key.key };
  }

  /** Wrapped keys: as a device, the ones addressed to it; as an admin, all of your topics' (GET /v1/keys). */
  listWrappedKeys(topic?: string) {
    return this.request<{ keys: (WrappedKey & { created_at: number })[] }>("GET", `/v1/keys${topic ? `?topic=${encodeURIComponent(topic)}` : ""}`);
  }

  /** Deletes wrapped keys for a topic, optionally only one kid and/or one device. */
  deleteWrappedKeys(topic: string, o: { kid?: string; device?: string } = {}) {
    const q = new URLSearchParams({ topic, ...(o.kid ? { kid: o.kid } : {}), ...(o.device ? { device: o.device } : {}) });
    return this.request<{ deleted: number }>("DELETE", `/v1/keys?${q}`);
  }

  /**
   * Fetches the wrapped keys addressed to this device, opens them with its device key, and uses
   * them for E2EE from then on (the newest key per topic wins). Needs `signRequests` (or a token
   * for the device's account plus `deviceKey`). Pass `unwrapper` where WebCrypto X25519 is
   * missing (React Native: `coreKeyUnwrapper` from @subetha/react-native). Returns the topics
   * whose keys were loaded.
   */
  async loadTopicKeys(o: { topic?: string; deviceKey?: DeviceKey; unwrapper?: KeyUnwrapper } = {}): Promise<Record<string, { kid: string; key: Uint8Array }>> {
    const dk = o.deviceKey ?? this.deviceKey;
    const unwrapper: KeyUnwrapper | undefined = o.unwrapper ?? (dk ? { deviceId: dk.deviceId, unwrap: (w) => unwrapTopicKey(w, dk) } : undefined);
    if (!unwrapper) throw new Error("loadTopicKeys needs a deviceKey or an unwrapper");
    const { keys } = await this.listWrappedKeys(o.topic);
    const loaded: Record<string, { kid: string; key: Uint8Array; at: number }> = {};
    for (const w of keys) {
      if (w.to !== unwrapper.deviceId) continue;
      const { created_at: at, ...wrapped } = w;
      const key = await unwrapper.unwrap(wrapped);
      if (key && (!loaded[w.topic] || at >= loaded[w.topic]!.at)) loaded[w.topic] = { kid: w.kid, key, at };
    }
    const out: Record<string, { kid: string; key: Uint8Array }> = {};
    for (const [t, { kid, key }] of Object.entries(loaded)) out[t] = this.topicKeys[t] = { kid, key };
    return out;
  }

  /** The HTML receipt for one payment (GET /v1/payments/{id}/receipt). */
  async receipt(id: string): Promise<string> {
    const r = await this.f(`${this.baseUrl}/v1/payments/${encodeURIComponent(id)}/receipt`, { headers: await this.headers() });
    const text = await r.text();
    if (!r.ok) throw new SubEthaError(r.status, (() => { try { return JSON.parse(text); } catch { return { message: text }; } })());
    return text;
  }
  payments(limit = 50) { return this.request<{ payments: { id: string; kind: "checkout" | "auto_recharge"; amount_micros: number; fee_micros: number; credit_micros: number; refunded_micros: number; disputed: boolean; created_at: number }[] }>("GET", `/v1/payments?limit=${limit}`); }
  prices() { return this.request<Record<string, unknown>>("GET", "/v1/prices"); }
  destinationPrices() { return this.request<Record<string, unknown>>("GET", "/v1/prices/destinations"); }
  createToken(body: { name?: string; scopes: string[]; transports?: Transport[]; deny_transports?: Transport[]; daily_cap_usd?: number; total_cap_usd?: number; origins?: string[]; ips?: string[]; expires_in_s?: number }) {
    return this.request<{ id: string; token: string; scopes: string[] }>("POST", "/v1/tokens", body);
  }
  listTokens() { return this.request<{ tokens: unknown[] }>("GET", "/v1/tokens"); }
  revokeToken(id: string) { return this.request("DELETE", `/v1/tokens/${encodeURIComponent(id)}`); }
  topics() { return this.request<{ topics: { name: string; policy: Record<string, unknown>; endpoint_subscriptions?: number; created_at?: number }[] }>("GET", "/v1/topics"); }
  topic(topic: string) { return this.request<Record<string, unknown>>("GET", `/v1/topics/${topicPath(topic)}`); }
  configureTopic(topic: string, policy: Record<string, unknown>) { return this.request("PUT", `/v1/topics/${topicPath(topic)}`, { policy }); }
  deleteTopic(topic: string) { return this.request<{ deleted: true }>("DELETE", `/v1/topics/${topicPath(topic)}`); }
  /** What a global topic name (`doorbell`) costs, and whether it's available, taken, for sale or reserved. */
  name(name: string) { return this.request<TopicName>("GET", `/v1/names/${encodeURIComponent(name)}`); }
  /** Your global names, or with `forSale` the ones other accounts are selling. */
  names(o: { forSale?: boolean } = {}) { return this.request<{ names: TopicName[] }>("GET", `/v1/names${o.forSale ? "?for_sale=1" : ""}`); }
  /** Buys a global name for at most `maxPriceUsdMicros`. Not refundable. */
  buyName(name: string, maxPriceUsdMicros: number) { return this.request<TopicName>("POST", `/v1/names/${encodeURIComponent(name)}/buy`, { max_price_usd_micros: maxPriceUsdMicros }); }
  /** Puts your name up for sale at a price, or takes it off (`null`). A sale deletes the topic's contents. */
  sellName(name: string, askUsdMicros: number | null) { return this.request<TopicName>("PATCH", `/v1/names/${encodeURIComponent(name)}`, { ask_usd_micros: askUsdMicros }); }
  listSlackTeams() { return this.request<{ teams: { team_id: string; team_name: string; created_at: number }[] }>("GET", "/v1/slack/teams"); }
  slackInstallUrl() { return this.request<{ url: string }>("GET", "/v1/slack/install"); }
  listDevices() { return this.request<{ devices: Record<string, unknown>[] }>("GET", "/v1/devices"); }
  updateDevice(id: string, body: { name?: string; capabilities?: string[]; paused?: boolean; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null }) {
    return this.request<Record<string, unknown>>("PATCH", `/v1/devices/${encodeURIComponent(id)}`, body);
  }
  revokeDevice(id: string) { return this.request<{ revoked: true }>("DELETE", `/v1/devices/${encodeURIComponent(id)}`); }
  /**
   * As a devicebasedauth.org device (the `dba` option), attach an Ed25519 signing key: topic keys
   * can then be sealed to it, and it signs requests (signRequests) and messages.
   */
  async attachDeviceKey(key: DeviceKey, o: { name?: string; capabilities?: string[] } = {}) {
    return this.request<{ id: string; enrolled: true; dba_device: string }>("POST", "/v1/devices/dba", { ...(await enrollmentProof(key)), ...o });
  }
  /** The account's link to a devicebasedauth.org account. */
  dbaLink() { return this.request<{ linked: boolean; dba_account: string | null; linked_at: number | null; issuer: string; audience: string }>("GET", "/v1/dba/link"); }
  /** Start linking (signed-in console sessions only): open `url`; devicebasedauth.org returns to /auth/dba/callback. */
  startDbaLink() { return this.request<{ url: string; expires_in: number }>("POST", "/v1/dba/link/start", {}); }
  finishDbaLink(code: string, state: string) { return this.request<{ linked: true; dba_account: string }>("POST", "/v1/dba/link/finish", { code, state }); }
  unlinkDba() { return this.request<{ linked: false }>("DELETE", "/v1/dba/link"); }
  listEndpoints() { return this.request<{ endpoints: Record<string, unknown>[] }>("GET", "/v1/endpoints"); }
  createEndpoint(body: { kind: string; address: string; name?: string; credential_id?: string; topics?: string[]; config?: Record<string, unknown>; inbound_topic?: string | null }) {
    return this.request<Record<string, unknown>>("POST", "/v1/endpoints", body);
  }
  verifyEndpoint(id: string, code: string) { return this.request<Record<string, unknown>>("POST", `/v1/endpoints/${encodeURIComponent(id)}/verify`, { code }); }
  updateEndpoint(id: string, body: { inbound_topic?: string | null }) { return this.request<Record<string, unknown>>("PATCH", `/v1/endpoints/${encodeURIComponent(id)}`, body); }
  testEndpoint(id: string, body: { topic?: string; title?: string; message?: string; priority?: number; tags?: string[] } = {}) {
    return this.request<Record<string, unknown>>("POST", `/v1/endpoints/${encodeURIComponent(id)}/test`, body);
  }
  deleteEndpoint(id: string) { return this.request<{ deleted: true }>("DELETE", `/v1/endpoints/${encodeURIComponent(id)}`); }
  listSubscriptions() { return this.request<{ subscriptions: Record<string, unknown>[] }>("GET", "/v1/subscriptions"); }
  createSubscription(body: { topic: string; endpoint_id: string; after_s?: number; min_priority?: number | null; filter?: { priority?: number[]; tags?: string[]; tags_any?: string[] } }) {
    return this.request<Record<string, unknown>>("POST", "/v1/subscriptions", body);
  }
  updateSubscription(id: string, body: { filter?: { priority?: number[]; tags?: string[]; tags_any?: string[] }; after_s?: number; min_priority?: number | null; paused?: boolean }) {
    return this.request<Record<string, unknown>>("PATCH", `/v1/subscriptions/${encodeURIComponent(id)}`, body);
  }
  deleteSubscription(id: string) { return this.request<{ deleted: true }>("DELETE", `/v1/subscriptions/${encodeURIComponent(id)}`); }
  /**
   * Register this device for push and subscribe it to `topics` (1–32), in one request. `token` is
   * the APNs device token (hex), the FCM registration token, or the Web Push subscription JSON.
   * Safe to call on every launch: the same token gets its endpoint back, and only missing
   * subscriptions are added. `credentialId` picks a BYO credential (POST /v1/push/credentials).
   * Keep `endpointId` for `unregisterPush`. Works with an API token that can manage endpoints, or
   * as a devicebasedauth.org device with `subetha:notify` (the endpoint is then the device's own).
   */
  async registerPush(kind: "apns" | "fcm" | "webpush", token: string, topics: string[], opts: { credentialId?: string; name?: string } = {}): Promise<PushRegistration> {
    const endpoint = await this.createEndpoint({ kind, address: token, topics: [...new Set(topics)], ...(opts.credentialId ? { credential_id: opts.credentialId } : {}), ...(opts.name ? { name: opts.name } : {}) });
    const subs = (endpoint.subscriptions ?? []) as { topic: string; created?: boolean }[];
    return { endpointId: endpoint.id as string, endpoint, addedTopics: subs.filter((s) => s.created).map((s) => s.topic) };
  }
  /** Stop push to this device: deletes the endpoint and its subscriptions. */
  unregisterPush(endpointId: string) { return this.deleteEndpoint(endpointId); }
  listSlackBindings() { return this.request<{ bindings: Record<string, unknown>[] }>("GET", "/v1/slack/bindings"); }
  createSlackBinding(body: { team_id: string; channel: string; topic: string; inbound?: boolean; outbound?: boolean }) {
    return this.request<Record<string, unknown>>("POST", "/v1/slack/bindings", body);
  }
  deleteSlackBinding(teamId: string, channel: string) {
    return this.request<{ deleted: true }>("DELETE", `/v1/slack/bindings?team_id=${encodeURIComponent(teamId)}&channel=${encodeURIComponent(channel)}`);
  }
  listPushCredentials() { return this.request<{ credentials: Record<string, unknown>[] }>("GET", "/v1/push/credentials"); }
  createPushCredential(body: { kind: "apns" | "fcm"; name?: string; is_default?: boolean; key_p8?: string; key_id?: string; team_id?: string; topic?: string; sandbox?: boolean; service_account?: string | Record<string, unknown>; project_id?: string; client_email?: string; private_key?: string; private_key_id?: string }) {
    return this.request<Record<string, unknown>>("POST", "/v1/push/credentials", body);
  }
  deletePushCredential(id: string) { return this.request("DELETE", `/v1/push/credentials/${encodeURIComponent(id)}`); }
  trace(topic: string, id: string) { return this.request<Record<string, unknown>>("GET", `/v1/traces/${id}?topic=${encodeURIComponent(topic)}`); }
  /** Deliver a stored message to one endpoint subscription again (the replay for a dead letter). Owner only. */
  redeliver(topic: string, id: string, subscription: string) { return this.request<{ queued: true; transport: Transport; cost_micros: number }>("POST", "/v1/redeliver", { topic, id, subscription }); }
  /**
   * @deprecated Money moved to tally: the relay answers `money_moved` (410) with `topup_url`, where
   * the account's linked devicebasedauth.org identity adds money (`account().topup_url`).
   */
  checkout(amountUsd: number, o: { saveCard?: boolean; successUrl?: string; cancelUrl?: string } = {}) {
    return this.request<{ url: string }>("POST", "/v1/billing/checkout", {
      amount_usd: amountUsd,
      ...(o.saveCard ? { save_card: true } : {}),
      ...(o.successUrl ? { success_url: o.successUrl } : {}),
      ...(o.cancelUrl ? { cancel_url: o.cancelUrl } : {}),
    });
  }
}
