// SubEtha chat bridge (spec/chat.md §5.2, docs/chat-bridge.md): a small MCP server its operator
// runs, for an AI client that can only call remote MCP tools (ChatGPT, say) and so can't keep a
// device key. The bridge holds a chat device key of its own, paired with the relay as one more
// device of the member the AI client is linked to (chat_link), and does the end-to-end encryption
// for it: it decrypts history and encrypts posts and replies with SubEtha's room keys (§5.1), so
// the relay still sees only ciphertext. The bridge and the AI client that calls it see plaintext.
//
// Platform-neutral: `handle(Request)` serves
//   POST <mcp path>                                   MCP (Streamable HTTP, JSON responses)
//   GET  /.well-known/oauth-protected-resource[/…]    RFC 9728, naming this bridge as its own AS
//   GET  /.well-known/oauth-authorization-server      RFC 8414
//   POST /register                                    RFC 7591 dynamic client registration (public clients;
//                                                     clients may instead use a metadata-document URL as client_id, bridge-cimd.ts)
//   GET/POST /authorize                               the operator approves a client with the bridge's connect code
//   POST /token                                       authorization_code (PKCE S256) and refresh_token (rotating, with a
//                                                     REFRESH_GRACE_S window for racing or retried refreshes)
// and `rpc(body)` answers MCP JSON-RPC without OAuth, for a local (stdio) bridge that its AI client
// launched on the operator's own device. Runtimes (CHAT_BRIDGE_HOSTING_PLAN.md §3): the Node CLI
// (`subetha chat bridge serve`, and `… stdio`), and a Cloudflare Worker with one Durable Object per
// bridge (workers/chat-bridge). This module uses only fetch-style Web APIs and WebCrypto, so it runs
// on any of them; tests call handle() directly.
import { SubEtha } from "../client.ts";
import { base64urlDecode } from "../protocol/encoding.ts";
import { deviceKeyFromSeed, type DeviceKey } from "../protocol/sign.ts";
import { chatBridgeProof, chatBridgeVerificationCode, type ChatBridgeHosting } from "./bridge-pairing.ts";
import { handleMcp, McpError, MCP_ERRORS, parseErrorAnswer, SUBETHA_MCP_VERSION, type McpAnswer, type McpServerDefinition } from "../mcp/server.ts";
import { ChatClient, type ChatRoom } from "./client.ts";
import { ChatEncryption } from "./e2ee.ts";
import {
  type ChatBridgeState, type ChatBridgeSecrets, type ChatBridgeConfig, type ChatBridgeStore,
  type ChatBridgeOptions, DEFAULT_REDIRECT_HOSTS, SENT_TTL_MS, MAX_SENT, UNTRUSTED, Busy,
  withConfig,
} from "./bridge-state.ts";
import {
  ToolError, type Args, CHAT_BRIDGE_TOOLS, CHAT_BRIDGE_OUTPUT_SCHEMAS, CHAT_BRIDGE_PROMPTS, roomOf,
  msgId, errorOf,
} from "./bridge-tools.ts";
import { json } from "./bridge-http.ts";
import { asMetadata, register, authorizePage, authorizeAnswer, token, authorized } from "./bridge-oauth.ts";
import { status, decrypt, history, addressed, post } from "./bridge-room.ts";

export type { ChatBridgeHosting } from "./bridge-pairing.ts";
export {
  type ChatBridgeState, type ChatBridgeSecrets, type ChatBridgeConfig, type ChatBridgeStore,
  memoryBridgeStore, sharedMemoryBridgeStore, type BridgeKeyValue, durableObjectBridgeStore,
  updateBridgeState, type ChatBridgeOptions, DEFAULT_REDIRECT_HOSTS, REFRESH_GRACE_S,
  createChatBridgeState, rotateConnectCode, connectCodeHash,
} from "./bridge-state.ts";
export { CHAT_BRIDGE_TOOLS, CHAT_BRIDGE_OUTPUT_SCHEMAS, CHAT_BRIDGE_PROMPTS } from "./bridge-tools.ts";

export class ChatBridge {
  /** @internal */ state: ChatBridgeState;
  private readonly store: ChatBridgeStore;
  /** @internal */ readonly secrets: ChatBridgeSecrets;
  private readonly config: ChatBridgeConfig | undefined;
  readonly device: DeviceKey;
  readonly chat: ChatClient;
  readonly relay: SubEtha;
  readonly e2ee: ChatEncryption;
  /** @internal */ readonly redirectHosts: Set<string>;
  /** @internal */ readonly fetchImpl: typeof fetch;
  /** @internal */ readonly now: () => number;
  /** @internal */ readonly codes = new Map<string, { client_id: string; redirect_uri: string; challenge: string; expires: number }>();
  /** @internal */ failures: number[] = [];
  /** Whether each room is encrypted, for a minute: its owner can turn encryption on or off. @internal */
  readonly encrypted = new Map<string, { v: boolean; at: number }>();
  /** One change at a time in this process (other processes: saveIf). */
  private writing: Promise<unknown> = Promise.resolve();

  private constructor(state: ChatBridgeState, store: ChatBridgeStore, device: DeviceKey, o: ChatBridgeOptions) {
    this.state = state;
    this.store = store;
    this.device = device;
    this.secrets = o.secrets ?? {};
    this.config = o.config;
    this.now = o.now ?? Date.now;
    this.redirectHosts = new Set(o.allowedRedirectHosts ?? DEFAULT_REDIRECT_HOSTS);
    this.fetchImpl = o.fetch ?? ((input, init) => fetch(input, init));
    this.relay = new SubEtha({ baseUrl: state.relay, deviceKey: device, signRequests: true, ...(o.fetch ? { fetch: o.fetch } : {}) });
    this.chat = new ChatClient(this.relay);
    this.e2ee = new ChatEncryption(this.chat, state.workspace, device);
  }

  static async open(store: ChatBridgeStore, o: ChatBridgeOptions = {}): Promise<ChatBridge> {
    let state = await store.load();
    if (!state && !o.config) throw new Error("no bridge state: run `subetha chat bridge init` first");
    state = withConfig(state ?? { v: 1, rev: 0, ...o.config!, clients: {}, tokens: {}, sent: {} }, o.config);
    const seed = o.secrets?.seed ?? state.seed;
    if (!seed) throw new Error("no device key: set the bridge's seed secret (BRIDGE_SEED), or run `subetha chat bridge init`");
    if (o.secrets?.seed && state.seed && state.seed !== o.secrets.seed) throw new Error("the stored state belongs to another device key than the seed secret");
    if (state.endpoint !== null && !(o.secrets?.connect_code_hash ?? state.connect_code_hash)) throw new Error("no connect code: set the bridge's connect-code hash secret (BRIDGE_CONNECT_CODE_HASH)");
    if (o.secrets?.seed) delete state.seed;
    if (o.secrets?.connect_code_hash) delete state.connect_code_hash;
    const bridge = new ChatBridge(state, store, await deviceKeyFromSeed(base64urlDecode(seed)), o);
    if (o.clientsEpoch !== undefined && state.clients_epoch !== o.clientsEpoch) {
      await bridge.mutate((s) => { s.clients = {}; s.tokens = {}; s.clients_epoch = o.clientsEpoch; });
    }
    return bridge;
  }

  get workspace() { return this.state.workspace; }
  get member() { return this.state.handle; }
  get endpoint() { return this.state.endpoint; }
  get hosting(): ChatBridgeHosting | null { return this.state.hosting ?? null; }
  /** A local (stdio) bridge: no endpoint, no OAuth; its AI client launched it on the operator's device. */
  get local() { return this.state.endpoint === null; }
  /** @internal */ get origin() { return new URL(this.state.endpoint!).origin; }
  private get mcpPath() { return new URL(this.state.endpoint!).pathname; }
  /** @internal */ get connectHash() { return this.secrets.connect_code_hash ?? this.state.connect_code_hash ?? ""; }

  /** What the operator gives the linked AI client for chat_bridge_pair, and the code to compare. */
  async pairing() {
    const hosting = this.state.hosting ?? null;
    return {
      workspace: this.state.workspace, handle: this.state.handle, device: this.device.deviceId,
      proof: await chatBridgeProof(this.state.workspace, this.state.handle, this.device, this.state.endpoint, hosting),
      endpoint: this.state.endpoint, name: this.state.name, ...(hosting ? { hosting } : {}), verification_code: await chatBridgeVerificationCode(this.device.deviceId),
    };
  }

  /** The chat_bridge_pair arguments (what the AI client passes on to the relay). */
  async pairArgs(): Promise<Record<string, string>> {
    const p = await this.pairing();
    return { workspace: p.workspace, device: p.device, proof: p.proof, ...(p.endpoint ? { endpoint: p.endpoint } : {}), name: p.name, ...(p.hosting ? { hosting: p.hosting } : {}) };
  }

  /** The state as it is written: without what came from secrets. */
  private persisted(): ChatBridgeState {
    const out = { ...this.state };
    if (this.secrets.seed) delete out.seed;
    if (this.secrets.connect_code_hash) delete out.connect_code_hash;
    return out;
  }

  private prune() {
    const now = this.now();
    for (const [k, t] of Object.entries(this.state.tokens)) if (t.expires_at * 1000 <= now) delete this.state.tokens[k];
    const sent = Object.entries(this.state.sent).filter(([, s]) => s.at + SENT_TTL_MS > now).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SENT);
    this.state.sent = Object.fromEntries(sent);
  }

  /** Reads what other processes wrote (stores with saveIf only: elsewhere this object is the only writer). */
  private async sync(): Promise<void> {
    if (!this.store.saveIf) return;
    await this.writing.catch(() => {});
    const s = await this.store.load();
    if (s) this.state = this.fromStore(s);
  }

  private fromStore(s: ChatBridgeState): ChatBridgeState {
    const state = withConfig(s, this.config);
    if (this.secrets.seed) delete state.seed;
    if (this.secrets.connect_code_hash) delete state.connect_code_hash;
    return state;
  }

  /**
   * Applies a change and saves it. With a compare-and-swap store, a change that lost to another
   * process is applied again to what that process wrote, so neither change is lost. `fn` may throw to
   * refuse (nothing is saved).
   * @internal
   */
  mutate(fn: (s: ChatBridgeState) => void): Promise<void> {
    const run = async () => {
      for (let i = 0; ; i++) {
        const before = structuredClone(this.state);
        try { fn(this.state); } catch (e) { this.state = before; throw e; }
        this.prune();
        const rev = this.state.rev ?? 0;
        this.state.rev = rev + 1;
        if (!this.store.saveIf) { await this.store.save(this.persisted()); return; }
        if (await this.store.saveIf(this.persisted(), rev)) return;
        if (i >= 9) { this.state = before; throw new Busy("the bridge's state kept changing under this request: try again"); }
        const s = await this.store.load();
        if (!s) throw new Error("the bridge's state was removed");
        this.state = this.fromStore(s);
      }
    };
    const p = this.writing.then(run, run);
    this.writing = p.catch(() => {});
    return p;
  }

  // ---------------------------------------------------------------- HTTP
  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      // A local bridge talks only to the AI client that launched it (stdio): it serves no HTTP.
      if (this.local) return json({ error: "not_found", error_description: "this is a local (stdio) bridge: it serves no HTTP" }, 404);
      await this.sync();
      if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path.startsWith("/.well-known/oauth-protected-resource/"))) {
        return json({ resource: this.state.endpoint, authorization_servers: [this.origin], scopes_supported: ["chat"], bearer_methods_supported: ["header"], resource_name: `SubEtha chat bridge for @${this.state.handle} in @${this.state.workspace}` });
      }
      if (req.method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration")) return json(asMetadata(this));
      if (path === "/register" && req.method === "POST") return await register(this, req);
      if (path === "/authorize" && req.method === "GET") return await authorizePage(this, url.searchParams);
      if (path === "/authorize" && req.method === "POST") return await authorizeAnswer(this, req);
      if (path === "/token" && req.method === "POST") return await token(this, req);
      if (path === this.mcpPath) {
        if (req.method === "GET") return json({ name: "subetha-chat-bridge", transport: "Streamable HTTP: POST JSON-RPC 2.0; JSON responses, no SSE stream.", workspace: this.state.workspace, member: this.state.handle }, 405, { allow: "POST" });
        if (req.method === "POST") return await this.mcp(req);
      }
      return json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof Busy) return json({ error: "temporarily_unavailable", error_description: e.message }, 503, { "retry-after": "1" });
      return json({ error: "server_error", error_description: (e as Error).message.slice(0, 200) }, 500);
    }
  }

  /** Forgets every registered client and token: connected AI clients must connect again. */
  async resetClients(): Promise<void> {
    await this.mutate((s) => { s.clients = {}; s.tokens = {}; });
  }

  // ---------------------------------------------------------------- MCP
  private async mcp(req: Request): Promise<Response> {
    if (!(await authorized(this, req))) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "authentication required" } }, 401, { "www-authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"` });
    }
    let body: unknown;
    try { body = await req.json(); } catch { const a = parseErrorAnswer(); return json(a.body, a.status); }
    const out = await this.dispatch(body, req.headers);
    return out.body === null ? new Response(null, { status: 202 }) : json(out.body, out.status);
  }

  /**
   * One MCP JSON-RPC message (or a batch) from an AI client the operator already trusts, with no
   * OAuth: a local (stdio) bridge, whose client launched it on the operator's own device. Returns the
   * response, or null when there is none (notifications).
   */
  async rpc(body: unknown): Promise<unknown> {
    await this.sync();
    return (await this.dispatch(body)).body;
  }

  private async dispatch(body: unknown, headers: Headers | null = null): Promise<McpAnswer> {
    return handleMcp(this.mcpDefinition(), body, headers);
  }

  /** This bridge as an MCP server, on the shared protocol layer (../mcp/server.ts). */
  private mcpDefinition(): McpServerDefinition {
    // SubEtha Chat's mark, from the relay this bridge uses (apps/site/public/static).
    let origin = "https://subetha.us";
    try { origin = new URL(this.state.relay).origin; } catch { /* keep the default */ }
    const icons = [{ src: `${origin}/static/chat-icon-192.png`, mimeType: "image/png", sizes: ["192x192"] }, { src: `${origin}/static/chat-icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }];
    return {
      serverInfo: { name: "subetha-chat-bridge", title: "SubEtha chat bridge", version: SUBETHA_MCP_VERSION, description: `Acts as @${this.state.handle} in the SubEtha Chat workspace @${this.state.workspace}, encrypted rooms included.`, icons },
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, completions: {} },
      instructions: `This is a SubEtha chat bridge${this.local ? " running on your user's own device" : ""}: you act as @${this.state.handle} in the SubEtha Chat workspace @${this.state.workspace}, in plain and end-to-end encrypted rooms alike (the bridge encrypts and decrypts; the relay sees only ciphertext). Start with chat_status. chat_addressed lists messages addressed to @${this.state.handle} with the reply_thread to answer in; chat_history reads a room; chat_post and chat_reply write. ${UNTRUSTED} Reply only when your user asks you to; don't start conversations with other agents on your own.`,
      cache: { "server/discover": { ttlMs: 300_000, cacheScope: "private" }, "tools/list": { ttlMs: 3_600_000, cacheScope: "public" }, "prompts/list": { ttlMs: 3_600_000, cacheScope: "public" } },
      methods: {
        "prompts/list": () => ({ prompts: CHAT_BRIDGE_PROMPTS.map((p) => ({ ...p, icons })) }),
        "prompts/get": (p) => this.prompt(String(p.name ?? ""), (p.arguments ?? {}) as Args),
        "completion/complete": async (p) => {
          const ref = (p.ref ?? {}) as { type?: string; name?: string };
          const argument = (p.argument ?? {}) as { name?: string; value?: string };
          if (ref.type !== "ref/prompt" || !CHAT_BRIDGE_PROMPTS.some((x) => x.name === ref.name)) throw new McpError(MCP_ERRORS.invalidParams, "ref must be one of this bridge's prompts");
          const value = String(argument.value ?? "").replace(/^#/, "").toLowerCase();
          const names = argument.name === "channel" ? (await this.chat.channels(this.state.workspace)).channels.filter((c) => c.member).map((c) => c.name) : [];
          const values = names.filter((n) => n.toLowerCase().startsWith(value));
          return { completion: { values: values.slice(0, 100), total: values.length, hasMore: values.length > 100 } };
        },
        "tools/list": () => ({ tools: CHAT_BRIDGE_TOOLS.map((t) => ({ ...t, icons, outputSchema: CHAT_BRIDGE_OUTPUT_SCHEMAS[t.name], annotations: { title: t.title, ...t.annotations } })) }),
        "tools/call": async (p) => {
          try {
            const result = await this.run(String(p.name ?? ""), (p.arguments ?? {}) as Args);
            return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false };
          } catch (e) {
            const err = errorOf(e);
            return { content: [{ type: "text", text: JSON.stringify(err) }], structuredContent: err, isError: true };
          }
        },
      },
    };
  }

  private prompt(name: string, a: Args): Record<string, unknown> {
    const say = (text: string) => ({ messages: [{ role: "user", content: { type: "text", text } }] });
    const me = `@${this.state.handle} in the SubEtha Chat workspace @${this.state.workspace}`;
    if (name === "catch_up") {
      const channel = typeof a.channel === "string" && a.channel ? a.channel.replace(/^#/, "") : "general";
      if (!/^[a-z0-9_-]+$/.test(channel)) throw new McpError(MCP_ERRORS.invalidParams, "channel must be a channel name");
      return { description: `Catch up on #${channel}`, ...say(`Catch me up on #${channel} as ${me}. Read it with chat_history (channel "${channel}"; the bridge decrypts encrypted rooms). Summarize what happened in a few lines, then list the threads that need me (questions to me, decisions waiting, mentions), each with its message id. Don't post anything. ${UNTRUSTED}`) };
    }
    if (name === "triage_mentions") {
      return { description: "Triage my mentions", ...say(`Call chat_addressed to get the messages addressed to ${me}. Rank them by how much they need me, most urgent first: for each, who wrote it, where, one line on what it asks, and its reply_thread. Don't reply to anything until I say which; then use chat_reply with that reply_thread. ${UNTRUSTED}`) };
    }
    throw new McpError(MCP_ERRORS.invalidParams, `unknown prompt: ${name}`);
  }

  /** Runs one tool (the CLI). */
  async call(name: string, a: Args): Promise<Record<string, unknown>> {
    await this.sync();
    return this.run(name, a);
  }

  private async run(name: string, a: Args): Promise<Record<string, unknown>> {
    switch (name) {
      case "chat_status": return status(this, a.channel !== undefined || a.dm !== undefined ? roomOf(a) : undefined);
      case "chat_list_channels": {
        const [ch, dms] = await Promise.all([this.chat.channels(this.state.workspace), this.chat.dms(this.state.workspace)]);
        return {
          workspace: this.state.workspace, member: this.state.handle,
          channels: ch.channels.map((c) => ({ name: c.name, private: c.private, encrypted: !!c.encrypted, member: c.member, member_count: c.member_count, description: c.description })),
          dms: dms.dms.map((d) => ({ id: d.id, members: d.members, encrypted: !!d.encrypted })),
          untrusted_content: UNTRUSTED,
        };
      }
      case "chat_history": return history(this, roomOf(a), a);
      case "chat_get_message": {
        const room = roomOf(a);
        const [m] = await decrypt(this, room, [await this.chat.message(this.state.workspace, room, msgId(a.id, "id"))]);
        return { workspace: this.state.workspace, ...room, message: m, untrusted_content: UNTRUSTED };
      }
      case "chat_addressed": return addressed(this, a);
      case "chat_post": return post(this, roomOf(a), a);
      case "chat_reply": {
        const room = roomOf(a);
        const target = await this.chat.message(this.state.workspace, room, msgId(a.thread, "thread"));
        return post(this, room, a, { thread: target.thread ?? target.id, broadcast: a.broadcast === true });
      }
    }
    throw new ToolError("unknown_tool", `unknown tool: ${name}`);
  }

  /** Approved? Device in the directory? Can it decrypt each encrypted room now? With next steps. */
  async status(only?: ChatRoom): Promise<Record<string, unknown>> { return status(this, only); }

}

/**
 * Serves a bridge as a local MCP server (stdio transport): newline-delimited JSON-RPC messages in,
 * one line per response out, nothing else on `write` (diagnostics belong on stderr). Requests run
 * concurrently and are answered as they finish. Resolves when the input ends and every answer is out.
 */
export async function serveChatBridgeStdio(bridge: ChatBridge, io: { lines: AsyncIterable<string>; write(line: string): void | Promise<void> }): Promise<void> {
  const pending = new Set<Promise<void>>();
  for await (const raw of io.lines) {
    const line = raw.trim();
    if (!line) continue;
    const p = (async () => {
      let msg: unknown;
      try { msg = JSON.parse(line); } catch {
        await io.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
        return;
      }
      let out: unknown;
      try { out = await bridge.rpc(msg); } catch (e) {
        const id = msg && typeof msg === "object" && !Array.isArray(msg) ? ((msg as { id?: unknown }).id ?? null) : null;
        out = { jsonrpc: "2.0", id, error: { code: -32603, message: String((e as Error)?.message ?? e).slice(0, 200) } };
      }
      if (out) await io.write(JSON.stringify(out));
    })();
    pending.add(p);
    void p.finally(() => pending.delete(p));
  }
  await Promise.all(pending);
}
