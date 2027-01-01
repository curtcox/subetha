// `subetha` CLI: pub | sub | tail | poll | cost | route | trace | ack | login | logout | whoami | lan | balance | prices | handles | token | topics | endpoints | subscriptions | devices | report | reports | export | dba | chat
import { dbaCommand, endpointsCommand, subscriptionsCommand, tokenCommand, topicsCommand } from "./alert-cli.ts";
import { chatCommand } from "./chat-cli.ts";
import { SubEtha, SubEthaError, type PublishOptions } from "./client.ts";
import { exportCommand, type ExportCliIo } from "./export-cli.ts";
import { handlesCommand } from "./handles-cli.ts";
import { isFault, offerProblem, sendProblem, type ProblemIo } from "./problem-cli.ts";
import { reportsCommand, type ReportsCliIo } from "./reports-cli.ts";
import { ownReporter, watchFetch } from "./reports/own.ts";
import { SDK_VERSION } from "./version.ts";
import { GossipNode } from "./edge/gossip.ts";
import type { LanHandle, LanOptions } from "./edge/lan-node.ts";
import { base64urlDecode, base64urlEncode, deviceKeyFromSeed, generateDeviceKey, isTopic, signEnvelope, ulid, type Envelope, type Transport } from "./protocol/index.ts";

interface Io extends Pick<ReportsCliIo, "reportKeys" | "lines">, Pick<ProblemIo, "ask" | "storage">, Pick<ExportCliIo, "exportFiles"> {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  readConfig: () => Promise<Config>;
  writeConfig: (c: Config) => Promise<void>;
  /** Optional custom fetch (for tests). */
  fetch?: typeof fetch;
  /** Read a local file for `pub --file` / `cost --file`. */
  readFile?: (path: string) => Promise<{ name: string; bytes: Uint8Array }>;
  /** Opens `initial` in the user's $EDITOR (for `chat post -e`) and returns what they saved. */
  editText?: (initial: string) => Promise<string>;
  /** Default device name for `subetha login` (attaching a signing key). */
  hostname?: string;
  /**
   * Authorization and DPoP headers for one request from this machine's devicebasedauth.org device
   * (Node: `dba [--profile NAME] headers METHOD URL`). Used by `subetha login` and `--dba` commands.
   */
  dbaHeaders?: (method: string, url: string, profile?: string) => Promise<Record<string, string>>;
  /** Optional sleep override for gate-approval polling (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Poll interval while waiting for DBA gate approval (default 2000 ms). */
  gatePollMs?: number;
  /** LAN shim (Node only): see edge/lan-node.ts. */
  startLan?: (node: GossipNode, onMessage: (e: Envelope) => void, opts?: LanOptions) => Promise<LanHandle>;
}
export interface Config { baseUrl?: string; token?: string; deviceSeed?: string; deviceId?: string; /** This machine's key for encrypted chat rooms (spec/chat.md §5.1). */ chatDeviceSeed?: string }

const HELP = `subetha — send and receive messages over any transport (https://subetha.us)

Usage:
  subetha pub <topic> [message] [-t title] [-p priority] [--tags a,b] [--click URL] [--icon URL]
                                 [--actions JSON] [--markdown | --content-type MIME] [--expires UNIX]
                                 [--hops N] [--key BASE64URL [--kid ID]] [--sign | --no-sign]
                                 [--file PATH] [--mode any|fast|all|cheap] [--deadline SECONDS]
                                 [--max-cost USD] [--deny sms,voice] [--allow ws,webpush] [--idem KEY]
  subetha sub <topic>[,<topic>…] [--since all|10m|<id>] [--json] [--priority 4,5] [--tags a]
                                 [--tags-any a,b] [--transport auto|ws|stream|poll] [--verify] [--require-signature]
                                 [--no-ack] [--key BASE64URL [--kid ID]]
  subetha tail <topic>           alias for sub --since all
  subetha poll <topic> [--since all] [--priority 4,5] [--tags a] [--tags-any a,b]
                                 [--key BASE64URL]
  subetha cost <topic> [message] [pub options]   dry-run: route plan + cost estimate
  subetha route …                alias for cost
  subetha trace <topic> <id>     show delivery plan, events, ack, and cost for a message
  subetha ack <topic> <id>       acknowledge a message (stops escalation)
  subetha login [token] [--url https://subetha.us] [--name DEVICE_NAME]
                                 with a token: save it; without one: attach this CLI's signing key
                                 through its devicebasedauth.org device (run first:
                                 dba enroll --aud subetha.us --action subetha:publish --action subetha:subscribe)
  subetha logout                 clear saved token and device credentials
  subetha whoami                 show current account / device login, and when a scoped credential expires
  subetha lan <topic>[,<topic>…] [--send MESSAGE] [--hops 2] [--relay t1,t2] [--for SECONDS] [--json]
                                 offline: gossip with SubEtha peers on the local network (no relay, free)
  subetha balance | prices
  subetha handles list | handles quote <handle> | handles claim <handle> [--dry-run] [--yes]
  subetha topics list | topics get <topic> | topics set <topic> [--policy JSON] [--retention-s N]
                                 [--daily-cap USD] [--min-priority JSON] [--dead-letter TOPIC]
                                 [--dead-letter-on a,b] [--quiet-hours JSON] | topics delete <topic>
  subetha endpoints list | endpoints add <kind> <address> [--topics t1] [--name NAME] [--format FORMAT]
                         | endpoints verify <id> <code> | endpoints update <id> [--name NAME]
                           [--inbound-topic TOPIC|none] | endpoints delete <id>
  subetha subscriptions list | subscriptions add <topic> <endpoint_id> [--after-s N] [--min-priority N]
                               [--priority 4,5] [--tags a,b] [--tags-any a,b] [--paused]
                             | subscriptions update <id> [options] | subscriptions delete <id>
  subetha report [what went wrong]
                                 report a problem with SubEtha: shows you exactly what would be sent, then asks
  subetha reports …              problem reports people send your apps: init, list, show, handled, mcp
  subetha export [--bundle FOLDER]
                                 everything in your account as JSON, or sealed on this device into a 256t export bundle
  subetha export add FILE --service NAME --bundle FOLDER | export open FILE
  subetha devices list | devices revoke <device_id>
  subetha dba status | dba link [--handle NAME] [--wait SECONDS] | dba unlink
  subetha token create --scopes publish:@me/* [--daily-cap USD] [--total-cap USD] [--expires-hours H|--expires-s S]
                       [--transports a,b] [--deny-transports a,b] [--origins URL] [--ips CIDR] [--name NAME]
                       [--sealed] [--wait SECONDS]
  subetha token list | token revoke <id>
  subetha chat …                 SubEtha Chat: workspaces, channels, DMs, posts, threads (subetha chat help)

Global flags: --url URL, --dba, --dba-profile NAME (act as an enrolled devicebasedauth.org device).
Environment: SUBETHA_TOKEN, SUBETHA_URL, SUBETHA_DBA, SUBETHA_DBA_PROFILE (override the saved login).`;

const DEFAULT_RELAY = "https://subetha.us";
const COMMAND_WORDS = new Set("pub publish cost route trace ack poll sub subscribe tail lan login logout whoami topics endpoints endpoint subscriptions subscription subs devices handles handle reports export balance prices token dba chat".split(" "));
const BOOL_FLAGS = new Set(["all", "undo", "edit", "dba", "sealed", "retain", "json", "sign", "no-sign", "no-ack", "verify", "require-signature", "markdown", "help", "setup", "yes", "dry-run"]);

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k!] = v;
      else if (BOOL_FLAGS.has(k!)) flags[k!] = true;
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("-")) flags[k!] = argv[++i]!;
      else flags[k!] = true;
    } else if (a === "-e") {
      flags.edit = true; // `chat post -e`: write the message in $EDITOR
    } else if (a === "-y") {
      flags.yes = true;
    } else if (/^-[a-z]$/.test(a)) {
      flags[a.slice(1)] = argv[i + 1] !== undefined ? argv[++i]! : true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const usd = (micros: number) => `$${(micros / 1e6).toFixed(6)}`;
/** ", expires <ISO time>" when the relay gives an expiry. */
const expiryText = (c?: { expires_at?: number | null }) => (typeof c?.expires_at === "number" ? `, expires ${new Date(c.expires_at).toISOString()}` : "");

/** Envelope fields from -t/-p/--tags for messages built locally (LAN). */
function pubFields(flags: Record<string, string | true>): Partial<Envelope> {
  const o = pubOptions(flags);
  return { ...(o.title ? { title: o.title } : {}), ...(o.priority ? { priority: o.priority } : {}), ...(o.tags ? { tags: o.tags } : {}) };
}

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
  ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".pdf": "application/pdf",
};
function mimeFor(name: string): string {
  const m = /\.[a-z0-9]+$/i.exec(name);
  return (m && MIME_BY_EXT[m[0].toLowerCase()]) || "application/octet-stream";
}

function pubOptions(flags: Record<string, string | true>): PublishOptions {
  const o: PublishOptions = {};
  if (typeof flags.t === "string") o.title = flags.t;
  if (typeof flags.title === "string") o.title = flags.title;
  const p = flags.p ?? flags.priority;
  if (typeof p === "string") {
    const names: Record<string, number> = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
    o.priority = (names[p] ?? Number(p)) as PublishOptions["priority"];
  }
  if (flags.tags) o.tags = list(flags.tags);
  if (typeof flags.click === "string") o.click = flags.click;
  if (typeof flags.icon === "string") o.icon = flags.icon;
  if (typeof flags.actions === "string") o.actions = JSON.parse(flags.actions) as PublishOptions["actions"];
  if (flags.markdown) o.contentType = "text/markdown";
  else if (typeof flags["content-type"] === "string") o.contentType = flags["content-type"] as PublishOptions["contentType"];
  if (typeof flags.expires === "string") o.expires = Number(flags.expires);
  if (typeof flags.hops === "string") o.hops = Number(flags.hops);
  if (flags["no-sign"]) o.sign = false;
  else if (flags.sign) o.sign = true;
  if (flags.mode || flags["max-cost"] || flags.deny || flags.allow || flags.deadline) {
    o.route = {};
    if (typeof flags.mode === "string") o.route.mode = flags.mode as NonNullable<PublishOptions["route"]>["mode"];
    if (typeof flags["max-cost"] === "string") o.route.maxCostUsd = Number(flags["max-cost"]);
    if (flags.deny) o.route.deny = list(flags.deny) as Transport[];
    if (flags.allow) o.route.allow = list(flags.allow) as Transport[];
    if (typeof flags.deadline === "string") o.route.deadlineS = Number(flags.deadline);
  }
  if (typeof flags.idem === "string") o.idempotencyKey = flags.idem;
  return o;
}

function applyCliKey(client: SubEtha, topics: string[], flags: Record<string, string | true>) {
  if (typeof flags.key !== "string") return;
  const key = base64urlDecode(flags.key);
  const kid = typeof flags.kid === "string" ? flags.kid : "cli";
  for (const t of topics) client.setTopicKey(t, { kid, key });
}

/** Why devicebasedauth.org said no, when the server passed it on: its code, then its reasons. */
function dbaReason(body: Record<string, unknown>): string {
  if (body.code !== "dba_denied" && body.code !== "dba_unavailable") return "";
  const reasons = (Array.isArray(body.reasons) ? body.reasons.flat() : []).filter((r) => typeof r === "string");
  const why = [...new Set([body.dba_code, ...reasons].filter((r) => typeof r === "string"))];
  return why.length ? ` (${why.join(", ")})` : "";
}

export async function main(argv: string[], io: Io, readStdin: () => Promise<string>): Promise<number> {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos.shift();
  if (!cmd || cmd === "help" || flags.help || flags.h) {
    io.out(HELP);
    return cmd ? 0 : 1;
  }
  const cfg = await io.readConfig();
  const baseUrl = io.env.SUBETHA_URL ?? (typeof flags.url === "string" ? flags.url : cfg.baseUrl);
  const dbaProfile = typeof flags["dba-profile"] === "string" ? flags["dba-profile"] : io.env.SUBETHA_DBA_PROFILE;
  const explicitDba = !!flags.dba || !!dbaProfile || ["1", "true", "yes"].includes((io.env.SUBETHA_DBA ?? "").toLowerCase());
  const savedToken = io.env.SUBETHA_TOKEN ?? cfg.token;
  const token = explicitDba ? undefined : savedToken;
  const dbaControlCmd = new Set(["topics", "endpoints", "endpoint", "subscriptions", "subscription", "subs", "token", "reports"]).has(cmd);
  const useDba = explicitDba || (!token && dbaControlCmd && !!io.dbaHeaders);
  if (useDba && !io.dbaHeaders) throw new Error("--dba needs the dba CLI (https://devicebasedauth.org)");
  const deviceKey = !useDba && !token && cfg.deviceSeed ? await deviceKeyFromSeed(base64urlDecode(cfg.deviceSeed)) : undefined;
  const dba = useDba ? { headers: (method: string, url: string) => io.dbaHeaders!(method, url, dbaProfile) } : undefined;
  const reporter = ownReporter("SubEtha CLI", SDK_VERSION), relay = baseUrl ?? DEFAULT_RELAY;
  // Which command and which flags, never what was given to them.
  reporter.step(`subetha ${COMMAND_WORDS.has(cmd) ? cmd : "(unknown)"}`, { flags: Object.keys(flags).filter((k) => /^[a-z-]{1,24}$/.test(k)).join(" ") });
  const plain: typeof fetch = io.fetch ?? ((input, init) => fetch(input, init)), watched = watchFetch(reporter, relay, plain);
  const client = new SubEtha({ baseUrl, token, deviceKey, signRequests: !!deviceKey, dba, fetch: watched });
  try {
    switch (cmd) {
      case "report":
        return await sendProblem(reporter, relay, plain, io, pos.join(" "));
      case "pub":
      case "publish": {
        const topic = pos.shift();
        if (!topic) throw new Error("usage: subetha pub <topic> [message]");
        applyCliKey(client, [topic], flags);
        const filePath = typeof flags.file === "string" ? flags.file : typeof flags.f === "string" ? flags.f : null;
        let m: Envelope;
        if (filePath) {
          if (!io.readFile) throw new Error("--file needs filesystem access");
          const file = await io.readFile(filePath);
          const message = pos.length ? pos.join(" ") : undefined;
          m = await client.publishFile(topic, { ...file, type: mimeFor(file.name) }, { ...pubOptions(flags), message });
        } else {
          const message = pos.length ? pos.join(" ") : await readStdin();
          m = await client.publish(topic, message, pubOptions(flags));
        }
        io.out(flags.json ? JSON.stringify(m) : `published ${m.id} to ${m.topic}`);
        return 0;
      }
      case "cost":
      case "route": {
        const topic = pos.shift();
        if (!topic) throw new Error("usage: subetha cost <topic> [message]");
        const filePath = typeof flags.file === "string" ? flags.file : typeof flags.f === "string" ? flags.f : null;
        const e = filePath
          ? await (async () => {
              if (!io.readFile) throw new Error("--file needs filesystem access");
              const file = await io.readFile(filePath);
              return client.estimateFile(topic, { ...file, type: mimeFor(file.name) }, { ...pubOptions(flags), message: pos.length ? pos.join(" ") : undefined });
            })()
          : await client.estimate(topic, pos.join(" ") || "test", pubOptions(flags));
        if (flags.json) io.out(JSON.stringify(e));
        else {
          io.out(`estimate: ${usd(e.estimate_usd_micros)}`);
          for (const d of e.plan as { transport: string; cost_micros: number; after_s: number }[]) io.out(`  ${d.transport.padEnd(8)} ${usd(d.cost_micros)}${d.after_s ? `  after ${d.after_s}s if unacked` : ""}`);
        }
        return 0;
      }
      case "trace": {
        const topic = pos.shift(), id = pos.shift();
        if (!topic || !id) throw new Error("usage: subetha trace <topic> <id>");
        io.out(JSON.stringify(await client.trace(topic, id), null, 2));
        return 0;
      }
      case "ack": {
        const topic = pos.shift(), id = pos.shift();
        if (!topic || !id) throw new Error("usage: subetha ack <topic> <id>");
        await client.ack(topic, id, "cli");
        io.out(`acked ${id} on ${topic}`);
        return 0;
      }
      case "poll": {
        const topic = pos.shift();
        if (!topic) throw new Error("usage: subetha poll <topic>");
        const topics = topic.split(",");
        applyCliKey(client, topics, flags);
        if (deviceKey && !flags.key) await client.loadTopicKeys().catch(() => {});
        const msgs = await client.poll(topics, {
          since: typeof flags.since === "string" ? flags.since : "all",
          priority: list(flags.priority)?.map(Number),
          tags: list(flags.tags),
          tagsAny: list(flags["tags-any"]),
        });
        for (const m of msgs) io.out(flags.json ? JSON.stringify(m) : `${m.topic}: ${m.title ? `[${m.title}] ` : ""}${m.message}`);
        return 0;
      }
      case "sub":
      case "subscribe":
      case "tail": {
        const topic = pos.shift();
        if (!topic) throw new Error(`usage: subetha ${cmd} <topic>`);
        const topics = topic.split(",");
        applyCliKey(client, topics, flags);
        if (deviceKey && !flags.key) await client.loadTopicKeys().catch(() => {});
        const since = typeof flags.since === "string" ? flags.since : cmd === "tail" ? "all" : undefined;
        await new Promise<void>(() => {
          client.subscribe(topics, (m) => io.out(flags.json ? JSON.stringify(m) : `${m.topic}: ${m.title ? `[${m.title}] ` : ""}${m.message}`), {
            since,
            priority: list(flags.priority)?.map(Number),
            tags: list(flags.tags),
            tagsAny: list(flags["tags-any"]),
            transport: typeof flags.transport === "string" ? (flags.transport as "auto" | "ws" | "stream" | "poll") : undefined,
            verify: !!flags.verify,
            requireSignature: !!flags["require-signature"],
            autoAck: !flags["no-ack"],
            onError: (e) => io.err(`reconnecting: ${e.message}`),
          });
        });
        return 0;
      }
      case "lan": {
        const topics = (pos.shift() ?? "").split(",").filter(Boolean);
        if (!topics.length || !topics.every(isTopic)) throw new Error("usage: subetha lan <topic>[,<topic>…] [--send MESSAGE]");
        if (!io.startLan) throw new Error("LAN gossip needs Node (UDP)");
        const node = new GossipNode();
        topics.forEach((t) => node.subscribe(t));
        list(flags.relay)?.forEach((t) => node.setRelayable(t, true));
        const lan = await io.startLan(node, (m) => io.out(flags.json ? JSON.stringify(m) : `${m.topic}: ${m.title ? `[${m.title}] ` : ""}${m.message}`), {
          port: typeof flags.port === "string" ? Number(flags.port) : undefined,
        });
        io.err(`lan node ${lan.nodeId} listening on udp ${lan.unicastPort}`);
        if (typeof flags.send === "string") {
          const now = Math.floor(Date.now() / 1000);
          const hops = typeof flags.hops === "string" ? Number(flags.hops) : 2;
          let env: Envelope = { id: ulid(), time: now, expires: now + 86_400, topic: topics[0]!, message: flags.send, hops, ...pubFields(flags) };
          if (deviceKey && !flags["no-sign"]) env = await signEnvelope(env, deviceKey);
          node.publish(env);
          await lan.resync();
        }
        const seconds = typeof flags.for === "string" ? Number(flags.for) : Infinity;
        await new Promise((r) => (Number.isFinite(seconds) ? setTimeout(r, seconds * 1000) : undefined));
        await lan.stop();
        return 0;
      }
      case "login": {
        const tok = pos.shift();
        const url = typeof flags.url === "string" ? flags.url : cfg.baseUrl;
        if (tok) {
          const next: Config = { token: tok, baseUrl: url };
          const acct = await new SubEtha({ baseUrl: next.baseUrl, token: tok, fetch: io.fetch }).account();
          await io.writeConfig(next);
          io.out(`logged in as ${acct.handle ? "@" + acct.handle : acct.id} (balance ${usd(acct.balance_usd_micros)})`);
          return 0;
        }
        // Enrollment through devicebasedauth.org (PLAN §9): the `dba` CLI's device, which the owner
        // approved there, attaches a fresh signing key; no bearer token is stored on disk and the
        // CLI signs its requests with that key.
        if (!io.dbaHeaders) throw new Error("bare `subetha login` needs the dba CLI (https://devicebasedauth.org); or pass an API token: subetha login <token>");
        const key = await generateDeviceKey();
        const name = typeof flags.name === "string" ? flags.name : io.hostname ? `cli (${io.hostname})` : "subetha-cli";
        const viaDba = new SubEtha({ baseUrl: url, fetch: io.fetch, dba: { headers: (m, u) => io.dbaHeaders!(m, u, dbaProfile) } });
        const attached = await viaDba.attachDeviceKey(key, { name, capabilities: ["ws", "lan"] });
        await io.writeConfig({ baseUrl: url, deviceSeed: base64urlEncode(key.seed!), deviceId: attached.id });
        io.out(`enrolled device ${attached.id} through devicebasedauth.org device ${attached.dba_device.replace(/^dba:/, "")}`);
        return 0;
      }
      case "logout": {
        await io.writeConfig({ baseUrl: cfg.baseUrl });
        io.out("logged out");
        return 0;
      }
      case "whoami": {
        if (useDba) {
          const w = await client.whoami();
          io.out(flags.json ? JSON.stringify(w) : `${w.handle ? "@" + w.handle : "(no handle)"} via devicebasedauth.org (${client.baseUrl})${expiryText(w.credential)}`);
          return 0;
        }
        if (deviceKey) {
          io.out(flags.json ? JSON.stringify({ kind: "device", device_id: deviceKey.deviceId, base_url: client.baseUrl }) : `device ${deviceKey.deviceId} (${client.baseUrl})`);
          return 0;
        }
        const acct = await client.account().catch((e: unknown) => { if (e instanceof SubEthaError && e.status === 403) return null; throw e; });
        if (!acct) {
          // Only an admin token may read the account; any other still says what it is itself.
          const w = await client.whoami();
          io.out(flags.json ? JSON.stringify(w) : `${w.handle ? "@" + w.handle : "(no handle)"} with ${w.credential?.scopes?.join(", ") ?? "this token"}${expiryText(w.credential)}`);
          return 0;
        }
        io.out(flags.json ? JSON.stringify(acct) : `${acct.handle ? "@" + acct.handle : acct.id} (${acct.tier}, balance ${usd(acct.balance_usd_micros)})`);
        return 0;
      }
      case "handles":
      case "handle":
        return await handlesCommand(client, pos, flags, io);
      case "topics":
        return await topicsCommand(client, pos, flags, io);
      case "endpoints":
      case "endpoint":
        return await endpointsCommand(client, pos, flags, io);
      case "subscriptions":
      case "subscription":
      case "subs":
        return await subscriptionsCommand(client, pos, flags, io);
      case "reports":
        return await reportsCommand(client, pos, flags, io);
      case "export":
        return await exportCommand(client, pos, flags, io);
      case "devices": {
        const sub = pos.shift();
        if (!sub || sub === "list") { io.out(JSON.stringify((await client.listDevices()).devices, null, 2)); return 0; }
        if (sub === "revoke" && pos[0]) { await client.revokeDevice(pos[0]); io.out(`revoked ${pos[0]}`); return 0; }
        throw new Error("usage: subetha devices list|revoke <device_id> (enroll devices at devicebasedauth.org)");
      }
      case "balance": {
        const b = await client.balance();
        io.out(`available ${usd(b.available_usd_micros)}  reserved ${usd(b.reserved_usd_micros)}`);
        return 0;
      }
      case "prices": {
        io.out(JSON.stringify(await client.prices(), null, 2));
        return 0;
      }
      case "token":
        return await tokenCommand(client, pos, flags, io, useDba);
      case "dba": {
        const wantDba = explicitDba || (!savedToken && pos[0] === "link" && !!io.dbaHeaders);
        if (wantDba && !io.dbaHeaders) throw new Error("--dba needs the dba CLI (https://devicebasedauth.org)");
        const adminClient = savedToken ? new SubEtha({ baseUrl, token: savedToken, fetch: io.fetch }) : undefined;
        const dbaClient = wantDba ? new SubEtha({ baseUrl, dba: { headers: (m, u) => io.dbaHeaders!(m, u, dbaProfile) }, fetch: io.fetch }) : undefined;
        return await dbaCommand({ admin: adminClient, dba: dbaClient }, pos, flags, io);
      }
      case "chat":
        return await chatCommand(client, pos, flags, {
          ...io,
          // Encrypted rooms: this machine's chat device key, made on first use and kept in the config.
          chatSeed: async () => {
            const now = await io.readConfig();
            if (now.chatDeviceSeed) return base64urlDecode(now.chatDeviceSeed);
            const key = await generateDeviceKey();
            await io.writeConfig({ ...now, chatDeviceSeed: base64urlEncode(key.seed!) });
            return key.seed!;
          },
        }, readStdin);
      default:
        io.err(`unknown command: ${cmd}\n\n${HELP}`);
        return 1;
    }
  } catch (e) {
    if (e instanceof SubEthaError) io.err(`error: ${e.code} (${e.status}): ${e.message}${dbaReason(e.body)}`);
    else io.err(`error: ${(e as Error).message}`);
    if (isFault(e)) {
      reporter.error(e);
      await offerProblem(reporter, relay, plain, io);
    }
    return 2;
  }
}
