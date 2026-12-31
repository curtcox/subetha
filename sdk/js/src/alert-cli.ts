// Alert-setup CLI commands (^cli-alert-setup): topics policy, endpoints, subscriptions,
// verification, and sealed DBA-approved tokens. Runs with either an API token or an enrolled
// devicebasedauth.org device (`--dba` / `--dba-profile` via `dba headers`).
import { SubEtha, SubEthaError } from "./client.ts";
import { generateSealingKey, openSealed, type Transport } from "./protocol/index.ts";

export type Flags = Record<string, string | true>;

export interface AlertCliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Optional sleep override (for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Poll interval while waiting for DBA gate approval (default 2000 ms). */
  gatePollMs?: number;
}

const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

const parseBool = (v: string | true | undefined, flag: string): boolean | undefined => {
  if (v === undefined) return undefined;
  if (v === true || v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new Error(`--${flag} must be true or false`);
};

const parseJson = <T>(v: string | true | undefined, flag: string): T | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`--${flag} needs a JSON value`);
  try { return JSON.parse(v) as T; } catch { throw new Error(`--${flag} must be valid JSON`); }
};

export const waitSeconds = (flags: Flags): number => {
  if (flags.wait === undefined) return 900;
  const n = Number(flags.wait);
  if (!Number.isFinite(n) || n < 0) throw new Error("--wait must be a non-negative number of seconds");
  return n;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Retries a DBA-gated call while the server answers `403 gate_pending`, printing progress only to
 * stderr so stdout stays clean (for piping sealed secrets or JSON). Each retry sends fresh DBA
 * headers through `SubEtha`'s `dba` provider. Once the wait has begun, a dropped connection doesn't end
 * it: the approval stays open meanwhile, so only GATE_WAIT_DROPS failures in a row give up.
 */
const GATE_WAIT_DROPS = 10;
export async function withGateWait<T>(fn: () => Promise<T>, io: AlertCliIo, maxWaitS: number): Promise<T> {
  const sleep = io.sleep ?? defaultSleep;
  const pollMs = io.gatePollMs ?? 2000;
  const deadline = Date.now() + maxWaitS * 1000;
  let announced = false, drops = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      // fetch() rejects with a TypeError when it gets no answer at all.
      if (announced && e instanceof TypeError && ++drops < GATE_WAIT_DROPS && Date.now() < deadline) {
        await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        continue;
      }
      drops = 0;
      if (!(e instanceof SubEthaError) || e.status !== 403 || e.body?.code !== "gate_pending") throw e;
      if (maxWaitS <= 0 || Date.now() >= deadline) throw e;
      if (!announced) {
        announced = true;
        const gr = e.body.gate_request as { id?: string; number?: string; approve_url?: string } | undefined;
        const detail = [gr?.id ? `request ${gr.id}` : "", gr?.number ? `code ${gr.number}` : "", gr?.approve_url ?? ""].filter(Boolean).join(" — ");
        io.err(`waiting for devicebasedauth.org gate approval${detail ? ` (${detail})` : ""}…`);
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }
}

/**
 * Stops before anyone is asked to approve something this relay can't do (`GET /v1/config`). A relay
 * that doesn't say, or can't be asked, gets the request and answers for itself.
 */
async function requireOnlineDecisions(client: SubEtha, what: string): Promise<void> {
  const config = await client.config().catch(() => null);
  if (config?.devicebasedauth?.online_decisions !== false) return;
  throw new Error(`${what} needs an online devicebasedauth.org decision, which ${client.baseUrl} has not enabled. Its operator must set DBA_API_KEY (infra/secrets.md); nothing was sent`);
}

export async function topicsCommand(client: SubEtha, pos: string[], flags: Flags, io: AlertCliIo): Promise<number> {
  const sub = pos.shift();
  if (!sub || sub === "list") {
    io.out(JSON.stringify((await client.topics()).topics, null, 2));
    return 0;
  }
  if (sub === "get") {
    const topic = pos.shift();
    if (!topic) throw new Error("usage: subetha topics get <topic>");
    io.out(JSON.stringify(await client.topic(topic), null, 2));
    return 0;
  }
  if (sub === "set") {
    const topic = pos.shift();
    if (!topic) throw new Error("usage: subetha topics set <topic> [--policy JSON] [--retention-s N] [--daily-cap USD] [--min-priority JSON] [--dead-letter TOPIC] [--dead-letter-on a,b] [--quiet-hours JSON]");
    const policy: Record<string, unknown> = { ...(parseJson<Record<string, unknown>>(flags.policy, "policy") ?? {}) };
    const pubRead = parseBool(flags["public-read"], "public-read");
    if (pubRead !== undefined) policy.public_read = pubRead;
    if (typeof flags["retention-s"] === "string") policy.retention_s = Number(flags["retention-s"]);
    if (typeof flags["daily-cap"] === "string") policy.daily_cap_micros = Math.round(Number(flags["daily-cap"]) * 1e6);
    if (typeof flags["monthly-cap"] === "string") policy.monthly_cap_micros = Math.round(Number(flags["monthly-cap"]) * 1e6);
    if (typeof flags["max-cost-per-message"] === "string") policy.max_cost_per_message_micros = Math.round(Number(flags["max-cost-per-message"]) * 1e6);
    if (typeof flags["rate-per-min"] === "string") policy.rate_per_min = Number(flags["rate-per-min"]);
    if (typeof flags.burst === "string") policy.burst = Number(flags.burst);
    if (flags["min-priority"] !== undefined) policy.min_priority = parseJson<Record<string, number>>(flags["min-priority"], "min-priority");
    if (typeof flags["dead-letter"] === "string") policy.dead_letter = flags["dead-letter"];
    if (flags["dead-letter-on"] !== undefined) policy.dead_letter_on = list(flags["dead-letter-on"]);
    if (flags["quiet-hours"] !== undefined) policy.quiet_hours = parseJson<Record<string, unknown>>(flags["quiet-hours"], "quiet-hours");
    io.out(JSON.stringify(await client.configureTopic(topic, policy), null, 2));
    return 0;
  }
  if (sub === "delete" && pos[0]) {
    await client.deleteTopic(pos[0]);
    io.out(`deleted ${pos[0]}`);
    return 0;
  }
  throw new Error("usage: subetha topics list|get <topic>|set <topic> [options]|delete <topic>");
}

export async function endpointsCommand(client: SubEtha, pos: string[], flags: Flags, io: AlertCliIo): Promise<number> {
  const sub = pos.shift();
  const waitS = waitSeconds(flags);
  if (!sub || sub === "list") {
    io.out(JSON.stringify((await client.listEndpoints()).endpoints, null, 2));
    return 0;
  }
  if (sub === "add" || sub === "create") {
    const kind = pos.shift(), address = pos.shift();
    if (!kind || !address) throw new Error("usage: subetha endpoints add <kind> <address> [--topics t1] [--name NAME] [--format FORMAT]");
    const body: Parameters<SubEtha["createEndpoint"]>[0] = {
      kind,
      address,
      ...(list(flags.topics) ? { topics: list(flags.topics) } : {}),
      ...(typeof flags.name === "string" ? { name: flags.name } : {}),
      ...(typeof flags.format === "string" ? { format: flags.format } : {}),
      ...(typeof flags.secret === "string" ? { secret: flags.secret } : {}),
      ...(typeof flags["bot-token"] === "string" ? { bot_token: flags["bot-token"] } : {}),
      ...(typeof flags.homeserver === "string" ? { homeserver: flags.homeserver } : {}),
      ...(typeof flags["access-token"] === "string" ? { access_token: flags["access-token"] } : {}),
      ...(typeof flags.qos === "string" ? { qos: Number(flags.qos) } : {}),
      ...(flags.retain ? { retain: true } : {}),
      ...(typeof flags["credential-id"] === "string" ? { credential_id: flags["credential-id"] } : {}),
    };
    const opts = typeof flags.idem === "string" ? { idempotencyKey: flags.idem } : {};
    const ep = await withGateWait(() => client.createEndpoint(body, opts), io, waitS);
    io.out(JSON.stringify(ep, null, 2));
    return 0;
  }
  if (sub === "verify") {
    const id = pos.shift(), code = pos.shift();
    if (!id || !code) throw new Error("usage: subetha endpoints verify <endpoint_id> <6-digit-code>");
    const ep = await withGateWait(() => client.verifyEndpoint(id, code), io, waitS);
    io.out(JSON.stringify(ep, null, 2));
    return 0;
  }
  if (sub === "update") {
    const id = pos.shift();
    if (!id) throw new Error("usage: subetha endpoints update <endpoint_id> [--name NAME] [--inbound-topic TOPIC|none] [--credential-id ID|none]");
    const body: Parameters<SubEtha["updateEndpoint"]>[1] = {};
    if (typeof flags.name === "string") body.name = flags.name;
    if (typeof flags["inbound-topic"] === "string") body.inbound_topic = flags["inbound-topic"] === "none" ? null : flags["inbound-topic"];
    if (typeof flags["credential-id"] === "string") body.credential_id = flags["credential-id"] === "none" ? null : flags["credential-id"];
    const ep = await withGateWait(() => client.updateEndpoint(id, body), io, waitS);
    io.out(JSON.stringify(ep, null, 2));
    return 0;
  }
  if (sub === "delete" && pos[0]) {
    await withGateWait(() => client.deleteEndpoint(pos[0]!), io, waitS);
    io.out(`deleted ${pos[0]}`);
    return 0;
  }
  throw new Error("usage: subetha endpoints list|add <kind> <address>|verify <id> <code>|update <id>|delete <id>");
}

function parseSubFilter(flags: Flags) {
  const filter: { priority?: number[]; tags?: string[]; tags_any?: string[] } = {};
  if (flags.priority !== undefined) filter.priority = list(flags.priority)?.map(Number);
  if (flags.tags !== undefined) filter.tags = list(flags.tags);
  if (flags["tags-any"] !== undefined) filter.tags_any = list(flags["tags-any"]);
  return Object.keys(filter).length ? filter : undefined;
}

export async function subscriptionsCommand(client: SubEtha, pos: string[], flags: Flags, io: AlertCliIo): Promise<number> {
  const sub = pos.shift();
  const waitS = waitSeconds(flags);
  if (!sub || sub === "list") {
    io.out(JSON.stringify((await client.listSubscriptions()).subscriptions, null, 2));
    return 0;
  }
  if (sub === "add" || sub === "create") {
    const topic = pos.shift(), endpointId = pos.shift();
    if (!topic || !endpointId) throw new Error("usage: subetha subscriptions add <topic> <endpoint_id> [--after-s N] [--min-priority 1..5] [--priority 4,5] [--tags a,b] [--tags-any a,b] [--paused]");
    const filter = parseSubFilter(flags);
    const paused = parseBool(flags.paused, "paused");
    const body: Parameters<SubEtha["createSubscription"]>[0] = {
      topic,
      endpoint_id: endpointId,
      ...(typeof flags["after-s"] === "string" ? { after_s: Number(flags["after-s"]) } : {}),
      ...(typeof flags["min-priority"] === "string" ? { min_priority: Number(flags["min-priority"]) } : {}),
      ...(paused !== undefined ? { paused } : {}),
      ...(filter ? { filter } : {}),
    };
    const created = await withGateWait(() => client.createSubscription(body), io, waitS);
    io.out(JSON.stringify(created, null, 2));
    return 0;
  }
  if (sub === "update") {
    const id = pos.shift();
    if (!id) throw new Error("usage: subetha subscriptions update <subscription_id> [--after-s N] [--min-priority 1..5|none] [--priority 4,5] [--tags a,b] [--tags-any a,b] [--paused true|false]");
    const filter = parseSubFilter(flags);
    const paused = parseBool(flags.paused, "paused");
    const body: Parameters<SubEtha["updateSubscription"]>[1] = {
      ...(typeof flags["after-s"] === "string" ? { after_s: Number(flags["after-s"]) } : {}),
      ...(typeof flags["min-priority"] === "string" ? { min_priority: flags["min-priority"] === "none" ? null : Number(flags["min-priority"]) } : {}),
      ...(paused !== undefined ? { paused } : {}),
      ...(filter ? { filter } : {}),
    };
    const updated = await withGateWait(() => client.updateSubscription(id, body), io, waitS);
    io.out(JSON.stringify(updated, null, 2));
    return 0;
  }
  if (sub === "delete" && pos[0]) {
    await withGateWait(() => client.deleteSubscription(pos[0]!), io, waitS);
    io.out(`deleted ${pos[0]}`);
    return 0;
  }
  throw new Error("usage: subetha subscriptions list|add <topic> <endpoint_id>|update <id>|delete <id>");
}

export async function tokenCommand(client: SubEtha, pos: string[], flags: Flags, io: AlertCliIo, useDba: boolean): Promise<number> {
  const sub = pos.shift();
  if (sub === "create") {
    const expiresS = typeof flags["expires-s"] === "string"
      ? Number(flags["expires-s"])
      : typeof flags["expires-hours"] === "string"
        ? Math.round(Number(flags["expires-hours"]) * 3600)
        : undefined;
    const base: Parameters<SubEtha["createToken"]>[0] = {
      name: typeof flags.name === "string" ? flags.name : undefined,
      scopes: list(flags.scopes) ?? [],
      daily_cap_usd: typeof flags["daily-cap"] === "string" ? Number(flags["daily-cap"]) : undefined,
      total_cap_usd: typeof flags["total-cap"] === "string" ? Number(flags["total-cap"]) : undefined,
      expires_in_s: expiresS,
      transports: list(flags.transports) as Transport[] | undefined,
      deny_transports: list(flags["deny-transports"]) as Transport[] | undefined,
      origins: list(flags.origins),
      ips: list(flags.ips),
    };
    const sealed = !!flags.sealed || useDba;
    if (sealed) {
      if (useDba) await requireOnlineDecisions(client, "creating a token from a device");
      const pair = await generateSealingKey();
      const res = await withGateWait(() => client.createToken({ ...base, seal_to: pair.publicJwk }), io, waitSeconds(flags));
      if (!res.sealed_token) throw new Error("server did not return a sealed_token");
      const secret = await openSealed(pair.privateJwk, res.sealed_token);
      // Write only the unsealed secret to stdout so it pipes cleanly into a secret store.
      io.out(secret);
      return 0;
    }
    const t = await client.createToken(base);
    if (!t.token) throw new Error("server did not return a token");
    io.out(t.token);
    return 0;
  }
  if (sub === "list") {
    io.out(JSON.stringify((await client.listTokens()).tokens, null, 2));
    return 0;
  }
  if (sub === "revoke" && pos[0]) {
    await client.revokeToken(pos[0]);
    io.out("revoked");
    return 0;
  }
  throw new Error("usage: subetha token create|list|revoke <id>");
}

export async function dbaCommand(
  clients: { admin?: SubEtha; dba?: SubEtha },
  pos: string[],
  flags: Flags,
  io: AlertCliIo,
): Promise<number> {
  const sub = pos.shift();
  if (!sub || sub === "status") {
    if (!clients.admin) throw new Error("subetha dba status needs an admin API token (run `subetha login <token>` or set SUBETHA_TOKEN)");
    io.out(JSON.stringify(await clients.admin.dbaLink(), null, 2));
    return 0;
  }
  if (sub === "unlink") {
    if (!clients.admin) throw new Error("subetha dba unlink needs an admin API token");
    await clients.admin.unlinkDba();
    io.out("unlinked");
    return 0;
  }
  if (sub === "link") {
    const waitS = waitSeconds(flags);
    const handle = typeof flags.handle === "string" ? flags.handle : undefined;
    // Device-credential path: new account (no admin token) or existing account (admin token + --dba).
    if (clients.dba) {
      await requireOnlineDecisions(clients.dba, "linking from a device");
      if (clients.admin) {
        if (handle) throw new Error("--handle is only used when creating a new SubEtha account (without an admin token)");
        const started = await clients.admin.startDbaLink({ mode: "device" });
        const linked = await withGateWait(() => clients.dba!.linkDbaDevice({ link_code: started.link_code }), io, waitS);
        io.out(flags.json ? JSON.stringify(linked) : `linked ${linked.dba_account} to ${linked.handle ? "@" + linked.handle : linked.account_id}`);
        return 0;
      }
      const linked = await withGateWait(() => clients.dba!.linkDbaDevice(handle ? { handle } : {}), io, waitS);
      io.out(flags.json ? JSON.stringify(linked) : `${linked.created ? "created and linked" : "linked"} ${linked.handle ? "@" + linked.handle : linked.account_id} (${linked.dba_account})`);
      return 0;
    }
    // Terminal OIDC path: admin token without --dba (no SubEtha console login needed).
    if (!clients.admin) throw new Error("subetha dba link needs an admin token (or --dba with the dba CLI installed)");
    if (handle) throw new Error("--handle is only used with --dba when creating a new SubEtha account");
    const started = await clients.admin.startDbaLink({ mode: "terminal" });
    io.err(`open in your browser to approve linking at devicebasedauth.org:\n  ${started.url}`);
    const sleep = io.sleep ?? defaultSleep;
    const deadline = Date.now() + waitS * 1000;
    for (;;) {
      const res = await clients.admin.pollDbaLink(started.state);
      if (res.linked) {
        io.out(flags.json ? JSON.stringify(res) : `linked ${res.dba_account}`);
        return 0;
      }
      if (waitS <= 0 || Date.now() >= deadline) {
        throw new Error("timed out waiting for devicebasedauth.org approval");
      }
      const delay = io.gatePollMs ?? Math.max(1000, res.retry_after * 1000);
      await sleep(Math.min(delay, Math.max(1, deadline - Date.now())));
    }
  }
  throw new Error("usage: subetha dba status|link [--handle NAME] [--wait SECONDS]|unlink");
}
