// A SubEtha chat bridge (sdk/js/src/chat/bridge.ts) as a Cloudflare Worker in its operator's own
// account, for AI clients that call only remote MCP servers (ChatGPT, Claude.ai):
// CHAT_BRIDGE_HOSTING_PLAN.md §6.3. Every request goes to one Durable Object, which runs
// ChatBridge.handle. Its state (registered clients, token hashes, retry records holding ciphertext)
// lives in the object's storage; the device seed and the connect-code hash come from Worker
// secrets and are never written there. The relay still sees only ciphertext; this Worker, its
// account's owner, Cloudflare and the AI client see plaintext.
import { DurableObject } from "cloudflare:workers";
import { ChatBridge, DEFAULT_REDIRECT_HOSTS, durableObjectBridgeStore } from "@subetha/sdk/chat/bridge";

export interface Env {
  BRIDGE: DurableObjectNamespace<ChatBridgeObject>;
  BRIDGE_RELAY?: string;
  BRIDGE_WORKSPACE?: string;
  BRIDGE_HANDLE?: string;
  BRIDGE_ENDPOINT?: string;
  BRIDGE_NAME?: string;
  /** A new value forgets every connected AI client and its tokens. */
  BRIDGE_CLIENTS_EPOCH?: string;
  /** Comma-separated OAuth redirect hosts beyond the defaults. */
  BRIDGE_ALLOW_REDIRECT_HOSTS?: string;
  /** Secret: the device key's 32-byte seed, base64url. */
  BRIDGE_SEED?: string;
  /** Secret: SHA-256 (hex) of the connect code. */
  BRIDGE_CONNECT_CODE_HASH?: string;
}

const REQUIRED = ["BRIDGE_RELAY", "BRIDGE_WORKSPACE", "BRIDGE_HANDLE", "BRIDGE_ENDPOINT", "BRIDGE_SEED", "BRIDGE_CONNECT_CODE_HASH"] as const;

/** The settings a deploy still has to give (names only, never values). */
export function missingSettings(env: Partial<Env>): string[] {
  return REQUIRED.filter((k) => !env[k]);
}

const notReady = (description: string) => new Response(JSON.stringify({ error: "not_configured", error_description: description }), {
  status: 503, headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "30" },
});

export default {
  async fetch(req, env) {
    // One bridge per Worker, so one object.
    return env.BRIDGE.get(env.BRIDGE.idFromName("bridge")).fetch(req);
  },
} satisfies ExportedHandler<Env>;

export class ChatBridgeObject extends DurableObject<Env> {
  private bridge: Promise<ChatBridge> | null = null;

  private open(): Promise<ChatBridge> {
    const e = this.env;
    return ChatBridge.open(durableObjectBridgeStore(this.ctx.storage), {
      config: { relay: e.BRIDGE_RELAY!.replace(/\/+$/, ""), workspace: e.BRIDGE_WORKSPACE!.replace(/^@/, ""), handle: e.BRIDGE_HANDLE!.replace(/^@/, ""), endpoint: new URL(e.BRIDGE_ENDPOINT!).toString(), name: e.BRIDGE_NAME || `${e.BRIDGE_HANDLE}-bridge`, hosting: "cloudflare" },
      secrets: { seed: e.BRIDGE_SEED!, connect_code_hash: e.BRIDGE_CONNECT_CODE_HASH! },
      clientsEpoch: e.BRIDGE_CLIENTS_EPOCH ?? "",
      allowedRedirectHosts: [...DEFAULT_REDIRECT_HOSTS, ...(e.BRIDGE_ALLOW_REDIRECT_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean)],
    });
  }

  override async fetch(req: Request): Promise<Response> {
    const missing = missingSettings(this.env);
    if (missing.length) return notReady(`This chat bridge isn't set up yet: give the Worker ${missing.join(", ")} (subetha chat bridge cloudflare shows how).`);
    this.bridge ??= this.open();
    let bridge: ChatBridge;
    try { bridge = await this.bridge; } catch (e) {
      this.bridge = null;
      return notReady(`This chat bridge can't start: ${String((e as Error).message).slice(0, 200)}`);
    }
    return bridge.handle(req);
  }
}
