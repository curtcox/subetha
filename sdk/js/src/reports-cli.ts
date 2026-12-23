// `subetha reports …`: turn problem reports on for a topic, and read them with the key kept here.
import type { SubEtha } from "./client.ts";
import type { Flags } from "./alert-cli.ts";
import { serveMcpStdio } from "./mcp/stdio.ts";
import { generateSealingKey, isTopic, REPORT_DEFAULTS, REPORT_ID_RE } from "./protocol/index.ts";
import { reportsMcpServer } from "./reports/mcp.ts";
import { plain, publicOf, REPORTS_ARE_DATA, ReportReader, type OpenedReport, type ReportKeys } from "./reports/reader.ts";

export interface ReportsCliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  /** This device's private keys for a topic's reports: a file only the user can read. */
  reportKeys?: { path: (topic: string) => string; read: (topic: string) => Promise<ReportKeys | null>; write: (topic: string, keys: ReportKeys) => Promise<void> };
  /** The lines an MCP client sends (`reports mcp`). */
  lines?: () => AsyncIterable<string>;
}

const REPORTS_HELP = `usage:
  subetha reports init <topic>                    take problem reports on a topic, and make the key that opens them
  subetha reports rotate <topic>                  a new key for new reports (after taking a read key back)
  subetha reports list <topic> [--app A] [--version V] [--text T] [--all] [--limit N] [--json]
  subetha reports show <topic> <number> [--json]
  subetha reports handled <topic> <number> [--undo]
  subetha reports delete <topic> <number>
  subetha reports mcp <topic>                     a local MCP server that lets an agent read them

The key stays on this device (or in SUBETHA_REPORTS_KEY, the contents of the key file). Back the file up:
reports can't be read without it. ${REPORTS_ARE_DATA}`;

const MAX_KEYS = 4;
const line = (r: OpenedReport) => [r.id, new Date(r.time * 1000).toISOString().slice(0, 16), r.handled ? "handled" : "new", r.problem ? `(${r.problem})` : `${r.app} ${r.version}`, r.error || r.note || "(no error or note)"].join("  ");

async function keysFor(topic: string, io: ReportsCliIo): Promise<ReportKeys | null> {
  const fromEnv = io.env.SUBETHA_REPORTS_KEY;
  if (!fromEnv) return (await io.reportKeys?.read(topic)) ?? null;
  const parsed = (() => { try { return JSON.parse(fromEnv) as Partial<ReportKeys>; } catch { return null; } })();
  if (!Array.isArray(parsed?.keys) || !parsed.keys.length) throw new Error("SUBETHA_REPORTS_KEY must hold the contents of a report key file");
  return { keys: parsed.keys };
}

/** Makes a key, saves it first, then tells the relay: a key the relay has and we lost would seal reports nobody can open. */
async function newKey(client: SubEtha, topic: string, io: ReportsCliIo, rotate: boolean): Promise<void> {
  if (!io.reportKeys) throw new Error("this needs a place to keep the key: run it with Node");
  const had = (await io.reportKeys.read(topic))?.keys ?? [];
  if (rotate && !had.length) throw new Error(`no key for ${topic} on this device; run: subetha reports init ${topic}`);
  const existing = (await client.topic(topic).catch((e: { status?: number }) => { if (e.status === 404) return null; throw e; })) as { policy?: { reports?: { keys?: { x: string }[] } } & Record<string, unknown> } | null;
  const policy = existing?.policy ?? {}, taken = policy.reports?.keys ?? [];
  if (!rotate && taken.length && !had.some((k) => k.x === taken[0]!.x)) throw new Error(`${topic} already takes reports with a key that isn't on this device. Copy its key file to ${io.reportKeys.path(topic)}, or a new key would leave the old reports unreadable here.`);
  const keep = !rotate && had.length ? had : [(await generateSealingKey()).privateJwk, ...had];
  if (keep !== had) await io.reportKeys.write(topic, { keys: keep });
  const now = keep.map(publicOf), older = taken.filter((k) => !now.some((n) => n.x === k.x));
  const set = (await client.configureTopic(topic, { ...policy, reports: { ...policy.reports, keys: [...now, ...older].slice(0, MAX_KEYS) } })) as { name?: string; policy?: { reports?: { retention_days?: number } } };
  io.err(rotate ? `${topic} has a new key. Reports from releases with the old one are still taken until you remove it from the topic's policy.` : `${topic} takes problem reports.`);
  io.err(`Key file: ${io.reportKeys.path(topic)} (keep a copy somewhere safe; without it nobody can read the reports)`);
  io.err("Put this in the app's configuration:");
  // The topic's real name: an app's visitors have no "@me/". Apps tell people the days, and refuse a setting without them.
  io.out(JSON.stringify({ topic: set.name ?? topic, key: publicOf(keep[0]!), days: set.policy?.reports?.retention_days ?? REPORT_DEFAULTS.retention_days }));
}

export async function reportsCommand(client: SubEtha, pos: string[], flags: Flags, io: ReportsCliIo): Promise<number> {
  const [sub, topic, number] = pos;
  if (!sub || !topic) throw new Error(REPORTS_HELP);
  if (!topic.startsWith("@me/") && !isTopic(topic)) throw new Error(`not a topic: ${topic}`);
  if (sub === "init" || sub === "rotate") {
    await newKey(client, topic, io, sub === "rotate");
    return 0;
  }
  const keys = await keysFor(topic, io);
  if (!keys && !["handled", "delete"].includes(sub)) throw new Error(`no key for ${topic} here: run "subetha reports init ${topic}", or copy the key file to ${io.reportKeys?.path(topic) ?? "this device"}`);
  const reader = new ReportReader(client, topic, keys ?? { keys: [] });
  if (sub === "list") {
    const text = (k: string) => (typeof flags[k] === "string" ? { [k]: flags[k] as string } : {});
    const found = await reader.list({ ...text("app"), ...text("version"), ...text("text"), ...(flags.all ? {} : { handled: false }), ...(Number(flags.limit) > 0 ? { limit: Number(flags.limit) } : {}) });
    for (const r of found) io.out(flags.json ? JSON.stringify(r) : line(r));
    if (!found.length) io.err("no reports");
    return 0;
  }
  if (sub === "mcp") {
    if (!io.lines) throw new Error("reports mcp needs Node");
    await serveMcpStdio(reportsMcpServer(reader, topic), { lines: io.lines(), write: io.out });
    return 0;
  }
  const id = (number ?? "").toUpperCase();
  if (!REPORT_ID_RE.test(id)) throw new Error(`a report number looks like R-0123456789AB\n\n${REPORTS_HELP}`);
  if (sub === "show") {
    const r = await reader.open(id);
    if (flags.json) io.out(JSON.stringify(r));
    else {
      io.err(REPORTS_ARE_DATA);
      io.out(line(r));
      // Line by line, so that nothing in a report can move the cursor or hide text.
      if (r.report) for (const l of JSON.stringify(r.report, null, 2).split("\n")) io.out(`${/^ */.exec(l)![0]}${plain(l, 20_000)}`);
    }
    return r.problem ? 1 : 0;
  }
  if (sub === "handled") {
    const r = await reader.handled(id, !flags.undo);
    io.out(`${r.id} is ${r.handled ? "handled" : "not handled"}`);
    return 0;
  }
  if (sub === "delete") {
    await reader.remove(id);
    io.out(`deleted ${id}`);
    return 0;
  }
  throw new Error(REPORTS_HELP);
}
