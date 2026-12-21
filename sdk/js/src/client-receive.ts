// SubEtha client, part of the SubEtha class (client.ts). Receiving: poll, fetch, ack and live subscriptions (WebSocket, streaming HTTP or polling).
import { decryptEnvelope, Deduper, type Envelope } from "./protocol/index.ts";
import { type SubscribeOptions, type Subscription, SubEthaError, topicPath } from "./client-base.ts";
import { SubEthaPublisher } from "./client-publish.ts";

/** Receiving: poll, fetch, ack and live subscriptions (WebSocket, streaming HTTP or polling). */
export class SubEthaReceiver extends SubEthaPublisher {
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

  protected async receive(env: Envelope): Promise<Envelope> {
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
}
