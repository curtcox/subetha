// `subetha chat bridge …` (Node only): set up and run a SubEtha chat bridge (chat/bridge.ts) for an
// AI client that is linked to an existing member but can't keep a device key itself (ChatGPT).
// The state file holds the bridge's device key and its OAuth tokens: it is written 0600.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ChatBridge, createChatBridgeState, DEFAULT_REDIRECT_HOSTS, rotateConnectCode, type ChatBridgeState, type ChatBridgeStore } from "./chat/bridge.ts";

export const BRIDGE_HELP = `subetha chat bridge — an MCP endpoint that reads and posts in end-to-end encrypted rooms for an
AI client linked to an existing member (ChatGPT as @dot, say). The bridge holds a chat device key
of its own; the relay sees only ciphertext. The bridge and the AI client that calls it see plaintext.

  subetha chat bridge init --workspace WS --handle H --endpoint https://HOST/mcp [--name N] [--relay URL] [--force]
        make the bridge's device key; prints the chat_bridge_pair values, the verification code,
        and the connect code (shown once) that lets an AI client connect to this bridge
  subetha chat bridge pair                        print the chat_bridge_pair values and verification code again
  subetha chat bridge status [ROOM]               approved? device registered? room keys? (ROOM: channel or dm:ID)
  subetha chat bridge serve [--port 8787] [--host 127.0.0.1] [--allow-redirect-host HOST]…
        serve MCP + OAuth; put it behind HTTPS at the --endpoint URL (e.g. a tunnel)
  subetha chat bridge rotate-code                 a new connect code (the old one stops working)
  subetha chat bridge reset-clients               forget every connected AI client and its tokens

  --state PATH (or SUBETHA_BRIDGE_STATE) picks the state file (default ~/.config/subetha/chat-bridge.json).`;

export interface BridgeCliIo {
  out(s: string): void;
  err(s: string): void;
  env: Record<string, string | undefined>;
  /** Started servers are handed here (tests close them). */
  onServer?(s: Server): void;
}

function parse(argv: string[]): { pos: string[]; flags: Record<string, string | true>; multi: Record<string, string[]> } {
  const pos: string[] = [], flags: Record<string, string | true> = {}, multi: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
    const v = inline ?? (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--") ? argv[++i]! : true);
    flags[k] = v;
    if (typeof v === "string") (multi[k] ??= []).push(v);
  }
  return { pos, flags, multi };
}

/** A JSON file store, written atomically with mode 0600. */
export function fileBridgeStore(path: string): ChatBridgeStore {
  return {
    async load() {
      try { return JSON.parse(await readFile(path, "utf8")) as ChatBridgeState; } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    async save(state) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(tmp, path);
    },
  };
}

/** node:http → the bridge's fetch-style handler. Logs method, path and status only (never bodies). */
export function bridgeServer(bridge: ChatBridge, log: (s: string) => void): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > 1_000_000) { res.writeHead(413).end(); return; }
        chunks.push(c as Buffer);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v); else if (Array.isArray(v)) headers.set(k, v.join(", "));
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks);
      const r = await bridge.handle(new Request(url, { method: req.method, headers, ...(body ? { body } : {}) }));
      const out: Record<string, string> = {};
      r.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(r.status, out);
      res.end(Buffer.from(await r.arrayBuffer()));
      log(`${req.method} ${url.pathname} ${r.status} ${Date.now() - started}ms`);
    } catch (e) {
      res.writeHead(500).end();
      log(`${req.method} ${req.url?.split("?")[0]} 500 ${(e as Error).message}`);
    }
  });
}

export async function runBridgeCli(argv: string[], io: BridgeCliIo): Promise<number> {
  const { pos, flags, multi } = parse(argv);
  const statePath = typeof flags.state === "string" ? flags.state : io.env.SUBETHA_BRIDGE_STATE ?? join(io.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "subetha", "chat-bridge.json");
  const store = fileBridgeStore(statePath);
  const show = (o: unknown) => io.out(JSON.stringify(o, null, 2));
  const open = () => ChatBridge.open(store, { allowedRedirectHosts: [...DEFAULT_REDIRECT_HOSTS, ...(multi["allow-redirect-host"] ?? [])] });
  try {
    switch (pos[0]) {
      case undefined: case "help":
        io.out(BRIDGE_HELP);
        return 0;
      case "init": {
        if ((await store.load()) && flags.force !== true) { io.err(`a bridge already exists in ${statePath} (pass --force to replace it: its device and connected clients are forgotten)`); return 1; }
        for (const k of ["workspace", "handle", "endpoint"]) if (typeof flags[k] !== "string") { io.err(`--${k} is required\n\n${BRIDGE_HELP}`); return 2; }
        const { state, connectCode } = await createChatBridgeState({
          workspace: flags.workspace as string, handle: flags.handle as string, endpoint: flags.endpoint as string,
          ...(typeof flags.name === "string" ? { name: flags.name } : {}), relay: typeof flags.relay === "string" ? flags.relay : io.env.SUBETHA_URL ?? "https://subetha.us",
        });
        await store.save(state);
        const p = await (await open()).pairing();
        io.out(`Bridge for @${p.handle} in @${p.workspace}, saved in ${statePath} (keep it private: it holds the device key).`);
        io.out(`\n1. In the AI client linked to @${p.handle} (its SubEtha connector), run chat_bridge_pair with:\n${JSON.stringify({ workspace: p.workspace, device: p.device, proof: p.proof, endpoint: p.endpoint, name: p.name })}`);
        io.out(`\n2. @${p.handle} opens the approval_url it returns, signed in to SubEtha Chat as itself, and types this verification code:\n   ${p.verification_code}`);
        io.out(`\n3. Serve the bridge at ${p.endpoint} (subetha chat bridge serve, behind HTTPS), add it to the AI client as an MCP connector with OAuth, and when its page asks, type this connect code (shown once):\n   ${connectCode}`);
        return 0;
      }
      case "pair": {
        const p = await (await open()).pairing();
        show({ chat_bridge_pair: { workspace: p.workspace, device: p.device, proof: p.proof, endpoint: p.endpoint, name: p.name }, verification_code: p.verification_code });
        return 0;
      }
      case "status": {
        const b = await open();
        const r = pos[1];
        show(await b.call("chat_status", r ? (r.startsWith("dm:") ? { dm: r.slice(3) } : { channel: r.replace(/^#/, "") }) : {}));
        return 0;
      }
      case "rotate-code": {
        const state = await store.load();
        if (!state) { io.err("no bridge: run subetha chat bridge init first"); return 1; }
        const code = await rotateConnectCode(state);
        await store.save(state);
        io.out(`New connect code (shown once): ${code}`);
        return 0;
      }
      case "reset-clients": {
        await (await open()).resetClients();
        io.out("Forgot every connected AI client and its tokens: they connect again with the connect code.");
        return 0;
      }
      case "serve": {
        const b = await open();
        const port = Number(flags.port ?? 8787);
        const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
        const server = bridgeServer(b, (s) => io.err(s));
        io.onServer?.(server);
        await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(port, host, () => res()); });
        const addr = server.address();
        const actual = typeof addr === "object" && addr ? addr.port : port;
        io.err(`SubEtha chat bridge for @${b.member} in @${b.workspace} on http://${host}:${actual} — public endpoint ${b.endpoint}`);
        if (io.onServer) return 0;
        await new Promise(() => {});
        return 0;
      }
    }
    io.err(`unknown command: chat bridge ${pos[0]}\n\n${BRIDGE_HELP}`);
    return 2;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  }
}
