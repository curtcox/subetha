// Stands between the chat client and the network: fetch and WebSocket for the relay's address are
// answered by the demo's relay, and everything else is refused, so nothing leaves the page.
import type { Envelope } from "@subetha/sdk";
import { ChatClient, type ChatTransport } from "@subetha/sdk/chat";
import { readFile } from "./files.ts";
import type { DemoRelay } from "./relay.ts";
import { answer } from "./routes.ts";
import { RELAY, RelayError } from "./state.ts";

/** The token chat is signed in with here. It opens nothing anywhere. */
export const DEMO_TOKEN = "demo_session";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function demoFetch(relay: DemoRelay): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url);
    if (url.origin !== RELAY) throw new TypeError(`The demo makes no requests, and this one was for ${url.origin}`);
    const file = /^\/file\/([a-z0-9_]+)$/.exec(url.pathname);
    if (file) {
      const f = readFile(relay.state, file[1]!);
      return f ? new Response(f.bytes.slice().buffer as ArrayBuffer, { headers: { "content-type": f.type } }) : json(404, { error: "not_found", message: "no such file" });
    }
    const type = req.headers.get("content-type") ?? undefined;
    const bytes = req.method === "GET" ? undefined : new Uint8Array(await req.arrayBuffer());
    const upload = /\/(uploads|emoji\/[^/]+)$/.test(url.pathname);
    const body = bytes?.length && !upload ? JSON.parse(new TextDecoder().decode(bytes)) as unknown : {};
    const account = req.headers.get("authorization") === `Bearer ${DEMO_TOKEN}` ? relay.state.me.id : null;
    try {
      return json(200, await answer(relay, account, req.method, url.pathname + url.search, body, upload ? { bytes, type } : {}));
    } catch (e) {
      if (e instanceof RelayError) return json(e.status, e.body);
      console.error(e);
      return json(500, { error: "internal", message: e instanceof Error ? e.message : String(e) });
    }
  };
}

/** A WebSocket on one of the relay's topics: says it is open, then brings each live event. */
export function demoWebSocket(relay: DemoRelay): typeof WebSocket {
  class DemoWebSocket extends EventTarget {
    readyState = 0;
    private stop: (() => void) | null = null;
    constructor(url: string | URL) {
      super();
      const topic = decodeURIComponent(new URL(url).pathname).replace(/^\//, "").replace(/\/ws$/, "");
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this.bring({ event: "open", topic });
        this.stop = relay.listen(topic, (env) => setTimeout(() => this.bring(env)));
      });
    }
    private bring(env: Envelope) {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(env) }));
    }
    send() { /* acknowledgements: nothing waits for them here */ }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.stop?.();
      setTimeout(() => this.dispatchEvent(new Event("close")));
    }
  }
  return DemoWebSocket as unknown as typeof WebSocket;
}

/** The chat client one of the sample members uses: the same requests, as that member. */
export function clientOf(relay: DemoRelay, account: string): ChatClient {
  const transport: ChatTransport = {
    request: async <T>(method: string, path: string, body?: unknown) => structuredClone(await answer(relay, account, method, path, structuredClone(body))) as T,
    requestBytes: async <T>(method: string, path: string, bytes: Uint8Array, headers?: Record<string, string>) => structuredClone(await answer(relay, account, method, path, {}, { bytes, type: headers?.["content-type"] })) as T,
  };
  return new ChatClient(transport);
}
