// `subetha chat bridge …` (Node only): set up and run a SubEtha chat bridge (chat/bridge.ts) for an
// AI client that is linked to an existing member but can't keep a device key itself (ChatGPT), or
// that runs it as a local MCP server (Claude Code, Claude Desktop: `… stdio`). It also sets up a
// bridge for the user's own Cloudflare account (workers/chat-bridge).
// The state file holds the bridge's device key and its OAuth tokens: it is written 0600.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, open as openFile, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ChatBridge, createChatBridgeState, DEFAULT_REDIRECT_HOSTS, rotateConnectCode, serveChatBridgeStdio, updateBridgeState, type ChatBridgeHosting, type ChatBridgeState, type ChatBridgeStore } from "./chat/bridge.ts";

export const BRIDGE_HELP = `subetha chat bridge — an MCP endpoint that reads and posts in end-to-end encrypted rooms for an
AI client linked to an existing member (ChatGPT as @dot, say). The bridge holds a chat device key
of its own; the relay sees only ciphertext. The bridge and the AI client that calls it see plaintext.

  subetha chat bridge init --workspace WS --handle H (--endpoint https://HOST/mcp | --stdio | --cloudflare --endpoint https://NAME.SUB.workers.dev/mcp)
                           [--name N] [--relay URL] [--force]
        make the bridge's device key; prints the chat_bridge_pair values, the verification code,
        and (except --stdio) the connect code (shown once) that lets an AI client connect to it.
        --endpoint alone: you serve it with Node (serve). --stdio: a local MCP server your AI client
        launches (Claude Code, Claude Desktop, Cursor…); no endpoint, no OAuth. --cloudflare: a
        Worker in your own Cloudflare account (workers/chat-bridge); prints how to deploy it.
  subetha chat bridge pair                        print the chat_bridge_pair values and verification code again
  subetha chat bridge status [ROOM]               approved? device registered? room keys? (ROOM: channel or dm:ID)
  subetha chat bridge serve [--port 8787] [--host 127.0.0.1] [--allow-redirect-host HOST]…
        serve MCP + OAuth; put it behind HTTPS at the --endpoint URL (e.g. a tunnel)
  subetha chat bridge stdio                       serve MCP on stdin/stdout, for an AI client that launches it
  subetha chat bridge cloudflare                  print the Cloudflare deploy steps again (no secrets)
  subetha chat bridge cloudflare-secrets          the Worker's secrets as JSON, for \`| npx wrangler secret bulk\`
                                                  (refuses to print to a terminal)
  subetha chat bridge rotate-code                 a new connect code (the old one stops working)
  subetha chat bridge reset-clients               forget every connected AI client and its tokens

  --state PATH (or SUBETHA_BRIDGE_STATE) picks the state file (default ~/.config/subetha/chat-bridge.json).`;

export interface BridgeCliIo {
  out(s: string): void;
  err(s: string): void;
  env: Record<string, string | undefined>;
  /** Started servers are handed here (tests close them). */
  onServer?(s: Server): void;
  /** stdio: the lines the AI client sends (default: this process's stdin). Responses go to `out`. */
  lines?: AsyncIterable<string>;
  /** Whether `out` is a terminal (cloudflare-secrets won't print secrets to one). */
  outIsTTY?: boolean;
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

/**
 * A JSON file store, written atomically with mode 0600. Several processes may share it (an AI client
 * starts a stdio bridge per session; the CLI changes it next to a running bridge), so it has
 * compare-and-swap: a lock file around read-compare-write.
 */
export function fileBridgeStore(path: string): ChatBridgeStore {
  const load = async (): Promise<ChatBridgeState | null> => {
    try { return JSON.parse(await readFile(path, "utf8")) as ChatBridgeState; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  const write = async (state: ChatBridgeState) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(tmp, path);
  };
  const lock = `${path}.lock`;
  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    for (let i = 0; ; i++) {
      try {
        const h = await openFile(lock, "wx", 0o600);
        await h.close();
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // A lock left by a process that died holding it.
        const age = await stat(lock).then((st) => Date.now() - st.mtimeMs, () => 0);
        if (age > 10_000) { await unlink(lock).catch(() => {}); continue; }
        if (i > 400) throw new Error(`the bridge state is locked (${lock}): another bridge process holds it`);
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 20));
      }
    }
    try { return await fn(); } finally { await unlink(lock).catch(() => {}); }
  };
  return {
    load,
    save: (state) => locked(() => write(state)),
    saveIf: (state, rev) => locked(async () => {
      const cur = await load();
      if ((cur?.rev ?? 0) !== rev) return false;
      await write(state);
      return true;
    }),
  };
}

/** What `init --cloudflare` and `cloudflare` print: how to deploy the bridge Worker (workers/chat-bridge). */
export function cloudflareSteps(s: Pick<ChatBridgeState, "relay" | "workspace" | "handle" | "endpoint" | "name">, statePath: string): string {
  const host = new URL(s.endpoint!).hostname;
  const worker = host.endsWith(".workers.dev") ? host.split(".")[0]! : "<worker-name>";
  const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
  const v = (k: string, val: string) => ` \\\n    --var ${q(`${k}:${val}`)}`;
  return `From a checkout of the SubEtha repository (pnpm install done), in workers/chat-bridge, signed in to your own Cloudflare account (npx wrangler login):

  npx wrangler deploy --name ${worker}${v("BRIDGE_RELAY", s.relay)}${v("BRIDGE_WORKSPACE", s.workspace)}${v("BRIDGE_HANDLE", s.handle)}${v("BRIDGE_ENDPOINT", s.endpoint!)}${v("BRIDGE_NAME", s.name)}
  subetha chat bridge cloudflare-secrets --state ${statePath} | npx wrangler secret bulk --name ${worker}

The Worker answers 503 until its secrets are set. Its URL must be ${s.endpoint} (it is signed into the pairing): ${host.endsWith(".workers.dev") ? "the Worker's name and your workers.dev subdomain make it" : "route that host to the Worker"}.
The device key stays in your Cloudflare account's Worker secrets and in ${statePath}; keep that file as its backup.`;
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
        const hosting: ChatBridgeHosting = flags.stdio === true ? "local" : flags.cloudflare === true ? "cloudflare" : "node";
        if (flags.stdio === true && flags.cloudflare === true) { io.err("--stdio and --cloudflare don't go together"); return 2; }
        for (const k of ["workspace", "handle", ...(hosting === "local" ? [] : ["endpoint"])]) if (typeof flags[k] !== "string") { io.err(`--${k} is required\n\n${BRIDGE_HELP}`); return 2; }
        if (hosting === "local" && flags.endpoint !== undefined) { io.err("a --stdio bridge has no --endpoint: your AI client launches it"); return 2; }
        const { state, connectCode } = await createChatBridgeState({
          workspace: flags.workspace as string, handle: flags.handle as string, hosting, ...(hosting === "local" ? {} : { endpoint: flags.endpoint as string }),
          ...(typeof flags.name === "string" ? { name: flags.name } : {}), relay: typeof flags.relay === "string" ? flags.relay : io.env.SUBETHA_URL ?? "https://subetha.us",
        });
        await store.save(state);
        const b = await open();
        const p = await b.pairing();
        io.out(`Bridge for @${p.handle} in @${p.workspace} (${hostingLabel(hosting)}), saved in ${statePath} (keep it private: it holds the device key).`);
        io.out(`\n1. In the AI client linked to @${p.handle} (its SubEtha connector), run chat_bridge_pair with:\n${JSON.stringify(await b.pairArgs())}`);
        io.out(`\n2. @${p.handle} opens the approval_url it returns, signed in to SubEtha Chat as itself, and types this verification code:\n   ${p.verification_code}`);
        if (hosting === "local") {
          io.out(`\n3. Add it to your AI client as a local (stdio) MCP server that runs:\n   subetha chat bridge stdio --state ${statePath}\n   (for example: claude mcp add subetha-bridge -- subetha chat bridge stdio --state ${statePath}). docs/chat-bridge.md has the setting for each client.`);
        } else if (hosting === "cloudflare") {
          io.out(`\n3. Deploy the bridge Worker to your own Cloudflare account:\n\n${cloudflareSteps(state, statePath)}`);
          io.out(`\n4. Add ${p.endpoint} to the AI client as an MCP connector with OAuth, and when its page asks, type this connect code (shown once):\n   ${connectCode}`);
        } else {
          io.out(`\n3. Serve the bridge at ${p.endpoint} (subetha chat bridge serve, behind HTTPS), add it to the AI client as an MCP connector with OAuth, and when its page asks, type this connect code (shown once):\n   ${connectCode}`);
        }
        return 0;
      }
      case "pair": {
        const b = await open();
        const p = await b.pairing();
        show({ chat_bridge_pair: await b.pairArgs(), verification_code: p.verification_code });
        return 0;
      }
      case "cloudflare": {
        const state = await store.load();
        if (!state) { io.err("no bridge: run subetha chat bridge init --cloudflare first"); return 1; }
        if (state.hosting !== "cloudflare") { io.err("this bridge wasn't made for Cloudflare (init --cloudflare)"); return 1; }
        io.out(cloudflareSteps(state, statePath));
        return 0;
      }
      case "cloudflare-secrets": {
        const state = await store.load();
        if (!state) { io.err("no bridge: run subetha chat bridge init --cloudflare first"); return 1; }
        if (state.hosting !== "cloudflare") { io.err("this bridge wasn't made for Cloudflare (init --cloudflare)"); return 1; }
        if (io.outIsTTY) { io.err("this prints the bridge's device key: pipe it to the Worker instead:\n  subetha chat bridge cloudflare-secrets | npx wrangler secret bulk --name <worker>"); return 2; }
        io.out(JSON.stringify({ BRIDGE_SEED: state.seed, BRIDGE_CONNECT_CODE_HASH: state.connect_code_hash }));
        return 0;
      }
      case "stdio": {
        const b = await open();
        if (!b.local) io.err(`note: this bridge was made to serve at ${b.endpoint}; serving it on stdio anyway`);
        io.err(`SubEtha chat bridge for @${b.member} in @${b.workspace} on stdio`);
        const rl = io.lines ? null : createInterface({ input: process.stdin, crlfDelay: Infinity });
        const write = io.lines ? (line: string) => io.out(line) : (line: string) => new Promise<void>((res) => { process.stdout.write(line + "\n", () => res()); });
        await serveChatBridgeStdio(b, { lines: io.lines ?? rl!, write });
        return 0;
      }
      case "status": {
        const b = await open();
        const r = pos[1];
        show(await b.call("chat_status", r ? (r.startsWith("dm:") ? { dm: r.slice(3) } : { channel: r.replace(/^#/, "") }) : {}));
        return 0;
      }
      case "rotate-code": {
        let hosting: string | undefined;
        const code = await updateBridgeState(store, (s) => { hosting = s.hosting; return rotateConnectCode(s); });
        io.out(`New connect code (shown once): ${code}`);
        if (hosting === "cloudflare") io.out(`Then give it to the Worker: subetha chat bridge cloudflare-secrets --state ${statePath} | npx wrangler secret bulk --name <worker>`);
        return 0;
      }
      case "reset-clients": {
        const b = await open();
        if (b.local) { io.err("a local (stdio) bridge has no connected clients: remove it from your AI client's MCP settings instead"); return 1; }
        if (b.hosting === "cloudflare") { io.err("this bridge's clients live in its Worker: change the Worker's BRIDGE_CLIENTS_EPOCH variable (any new value) to forget them all"); return 1; }
        await b.resetClients();
        io.out("Forgot every connected AI client and its tokens: they connect again with the connect code.");
        return 0;
      }
      case "serve": {
        const b = await open();
        if (b.local) { io.err("a local (stdio) bridge has no endpoint to serve: its AI client runs `subetha chat bridge stdio`"); return 1; }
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

const hostingLabel = (h: ChatBridgeHosting) => ({ local: "local, on stdio", node: "served with Node", cloudflare: "a Worker in your Cloudflare account", other: "self-hosted" })[h];
