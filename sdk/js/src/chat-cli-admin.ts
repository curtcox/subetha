// `subetha chat` commands: mechanisms and policies, search, export and import, feeds, webhooks and completion.
import { ChatClient, type ChatSearchAllPage, type ChatSearchPage } from "./chat/client.ts";
import { parseRoom, when, type ChatCli } from "./chat-cli-shared.ts";

/** Runs `sub` if it is one of these commands; undefined if it isn't. */
export async function adminCommands(sub: string | undefined, x: ChatCli): Promise<number | undefined> {
  const { readStdin, chat, pos, flags, io, str, json, readFile, target, need } = x;
  switch (sub) {
    case "mechanisms": {
      const r = await chat.mechanisms();
      if (flags.json) { json(r); return 0; }
      for (const m of r.mechanisms) io.out(`${m.id.padEnd(24)} ${m.operator.padEnd(7)} ${m.title}${m.reason ? `  (${m.reason})` : ""}`);
      return 0;
    }
    case "policy": {
      const action = ["set", "accept", "withdraw", "audit"].includes(pos[0] ?? "") ? pos.shift() : undefined;
      if (action === "audit") {
        const ws = need(pos.shift(), "policy audit WS [--channel C]");
        const r = await chat.policyAudit(ws, { ...(str("channel") ? { channel: str("channel")!.replace(/^#/, "") } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}) });
        if (flags.json) { json(r); return 0; }
        for (const e of r.entries) {
          const where = e.scope === "workspace" ? "workspace" : `#${e.scope.slice(2)}`;
          const what = e.action === "policy.set" ? `set ${e.mechanism} ${(e.detail as { from?: string })?.from ?? ""} → ${(e.detail as { to?: string })?.to ?? ""}` : `${e.action === "consent.accept" ? "accepted" : "withdrew"} ${e.mechanism}`;
          io.out(`${new Date(e.time).toISOString()}  @${e.actor_handle ?? "?"}  ${where}: ${what}`);
        }
        return 0;
      }
      const usage = action ? `policy ${action} TARGET …` : "policy TARGET";
      const { ws, channel } = target(pos.shift(), usage);
      if (action === "set") {
        if (!pos.length) throw new Error("usage: subetha chat policy set TARGET MECH=STATE …");
        const patch: Record<string, "forbid"> = {};
        for (const kv of pos) {
          const [k, v] = kv.split("=");
          if (!k || !v) throw new Error(`expected MECH=STATE, got ${kv}`);
          patch[k] = v as "forbid";
        }
        const r = await chat.setPolicy(ws, patch, channel);
        if (flags.json) json(r);
        else io.out(r.changes.length ? r.changes.map((c) => `${c.mechanism}: ${c.from} → ${c.to}`).join("\n") : "no change");
        return 0;
      }
      if (action === "accept") {
        const ids = need(pos.shift(), "policy accept TARGET MECH[,MECH…]").split(",").map((x) => x.trim()).filter(Boolean);
        await chat.consent(ws, ids, channel);
        io.out(`accepted ${ids.join(", ")}${channel ? ` in #${channel}` : ""}`);
        return 0;
      }
      if (action === "withdraw") {
        const id = need(pos.shift(), "policy withdraw TARGET MECH");
        await chat.withdrawConsent(ws, id, channel);
        io.out(`withdrew ${id}${channel ? ` in #${channel}` : ""}`);
        return 0;
      }
      const p = await chat.policy(ws, channel);
      if (flags.json) { json(p); return 0; }
      for (const m of p.mechanisms) {
        const e = m.effective;
        // Without --all, only what differs from the defaults or needs you.
        const interesting = flags.all || m.operator || m.workspace || m.channel || e.consent_scope;
        if (!interesting) continue;
        const state = e.locked ? "forbidden" : e.enabled ? (e.consent_scope ? `opt-in (${e.consent_rule}, ${m.accepted_count}/${m.of} accepted)` : "on") : "off";
        io.out(`${m.id.padEnd(24)} ${state}  [${e.decided_by}]${m.applies ? "" : `  — ${m.reason}`}`);
      }
      return 0;
    }
    case "search": {
      const usage = "search WS QUERY… [--meaning] | search --all QUERY… [--relevant] [--limit N] [--cursor C] [--json]";
      const ws = flags.all ? null : need(pos.shift(), usage);
      // `--all walrus` and `--relevant walrus` read the next word as the flag's value: it's the query's.
      const words = [flags.all, flags.relevant, flags.meaning].filter((v): v is string => typeof v === "string");
      if (flags.meaning && ws === null) throw new Error("--meaning searches one workspace at a time");
      const q = need([...words, ...pos].join(" ").trim() || undefined, usage);
      const o = { ...(flags.relevant ? { sort: "relevant" as const } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}), ...(str("cursor") ? { cursor: str("cursor") } : {}) };
      const r: ChatSearchPage & { skipped?: ChatSearchAllPage["skipped"] } = ws === null ? await chat.searchAll(q, o) : await chat.search(ws, q, flags.meaning ? { ...o, sort: "semantic" } : o);
      if (flags.json) { json(r); return 0; }
      if (!r.results.length) io.out(`nothing found for ${q}`);
      for (const x of r.results) io.out(`${when(x.time)}  ${x.workspace ? `@${x.workspace} ` : ""}${x.channel ? `#${x.channel}` : "DM"}  ${x.from.handle ? `@${x.from.handle}` : "?"}: ${x.snippet.replace(/\s+/g, " ")}\n    ${x.permalink}`);
      for (const s of r.skipped ?? []) io.out(`(@${s.workspace} not searched: ${s.reason.replace(/_/g, " ")})`);
      if (r.has_more && r.cursor) io.out(`… more: --cursor ${r.cursor}`);
      return 0;
    }
    case "export": {
      const { ws, room } = parseRoom(pos.shift());
      for await (const m of chat.exportRoom(ws, room)) io.out(JSON.stringify(m));
      return 0;
    }
    case "import": {
      const ws = need(pos.shift(), "import WS [FILE] [--channel C] [--no-create] [--no-attribution] [--dry-run] [--json]");
      const filePath = pos.shift();
      const ndjson = filePath ? new TextDecoder().decode((await readFile(filePath)).bytes) : await readStdin();
      const r = await chat.importExport(ws, ndjson, {
        ...(str("channel") ? { channel: str("channel") } : {}),
        ...(flags["no-create"] ? { createChannels: false } : {}),
        ...(flags["no-attribution"] ? { preserveAttribution: false } : {}),
        ...(flags["dry-run"] ? { dryRun: true } : {}),
      });
      if (flags.json) { json(r); return 0; }
      const ch = r.created_channels.length ? ` (created #${r.created_channels.join(", #")})` : "";
      io.out(`${r.dry_run ? "[dry-run] would import" : "imported"} ${r.imported} message(s) into @${r.workspace}${ch}; ${r.threads_restored} thread reply/replies restored`);
      return 0;
    }
    case "feed": {
      if (pos[0] === "revoke") {
        pos.shift();
        const ws = need(pos.shift(), "feed revoke WS ID"), id = need(pos.shift(), "feed revoke WS ID");
        await chat.revokeFeed(ws, id);
        io.out(`revoked ${id}`);
        return 0;
      }
      const usage = "feed ROOM [--thread ID] [--title T] | feed WS --inbox | feed WS --search QUERY";
      const ref = need(pos.shift(), usage);
      const o: Parameters<ChatClient["createFeed"]>[1] = {};
      let ws = ref;
      if (flags.inbox || flags.search) {
        if (ref.includes("/")) throw new Error(`usage: subetha chat ${usage}`);
        if (flags.search) { o.scope = "search"; o.query = need(str("search"), usage); } else o.scope = "inbox";
      }
      else {
        const r = parseRoom(ref);
        ws = r.ws;
        Object.assign(o, "channel" in r.room ? { channel: r.room.channel } : { dm: r.room.dm });
        if (str("thread")) o.thread = str("thread");
      }
      if (str("title")) o.title = str("title");
      const f = await chat.createFeed(ws, o);
      if (flags.json) { json(f); return 0; }
      io.out(`${f.title} (${f.id}); keep these URLs private, they read as you:`);
      for (const [k, v] of Object.entries(f.urls)) io.out(`  ${k.padEnd(4)} ${v}`);
      return 0;
    }
    case "feeds": {
      const ws = need(pos.shift(), "feeds WS [--all]");
      const r = await chat.feeds(ws, { all: !!flags.all });
      if (flags.json) { json(r); return 0; }
      for (const f of r.feeds) io.out(`${f.id}  ${f.scope.padEnd(6)} ${f.title}${f.revoked ? "  (revoked)" : ""}${f.last_read_at ? `  last read ${when(f.last_read_at)}` : ""}`);
      return 0;
    }
    case "webhook": {
      const action = pos.shift();
      if (action === "add") {
        const usage = "webhook add ROOM --incoming [--bot H] | webhook add ROOM --url URL [--slack] [--trigger W,…] [--kinds post,reply] [--bot H]";
        const { ws, room } = parseRoom(need(pos.shift(), usage));
        if (!("channel" in room)) throw new Error("webhooks belong to channels");
        const common = { channel: room.channel, ...(str("name") ? { name: str("name") } : {}), ...(str("bot") ? { bot: str("bot")!.replace(/^@/, "") } : {}) };
        const list = (k: string) => str(k)?.split(",").map((x) => x.trim()).filter(Boolean);
        const w = flags.incoming
          ? await chat.createWebhook(ws, { direction: "incoming", ...common })
          : await chat.createWebhook(ws, {
            direction: "outgoing", ...common, url: need(str("url"), usage), ...(flags.slack ? { format: "slack" as const } : {}),
            ...(list("trigger") ? { triggers: list("trigger") } : {}), ...(list("kinds") ? { kinds: list("kinds") as ("post" | "reply")[] } : {}),
          });
        if (flags.json) { json(w); return 0; }
        if (w.direction === "incoming") io.out(`${w.id}: POST Slack-format JSON to\n  ${w.url}\n(posts in #${w.channel} as @${w.bot}; the URL is shown once)`);
        else io.out(`${w.id}: #${w.channel} → ${w.url} (${w.format})\nsecret: ${w.secret}  (signs each delivery; shown once)`);
        return 0;
      }
      const ws = need(pos.shift(), "webhook delete|enable|disable|rotate WS ID"), id = need(pos.shift(), "webhook delete|enable|disable|rotate WS ID");
      if (action === "delete") { await chat.deleteWebhook(ws, id); io.out(`deleted ${id}`); return 0; }
      if (action !== "enable" && action !== "disable" && action !== "rotate") throw new Error("usage: subetha chat webhook add|delete|enable|disable|rotate …");
      const w = await chat.updateWebhook(ws, id, action === "rotate" ? { rotate: true } : { disabled: action === "disable" });
      if (flags.json) { json(w); return 0; }
      io.out(action === "rotate" ? (w.url ? `new URL: ${w.url}` : `new secret: ${w.secret}`) : `${action}d ${id}`);
      return 0;
    }
    case "webhooks": {
      const ws = need(pos.shift(), "webhooks WS [--channel C]");
      const r = await chat.webhooks(ws, str("channel")?.replace(/^#/, ""));
      if (flags.json) { json(r); return 0; }
      for (const w of r.webhooks) {
        const what = w.direction === "incoming" ? `→ #${w.channel} as @${w.bot}` : `#${w.channel} → ${w.url} (${w.format}${w.triggers?.length ? `, triggers ${w.triggers.join(" ")}` : ""})`;
        io.out(`${w.id}  ${w.direction.padEnd(8)} ${w.name}: ${what}${w.disabled ? "  [disabled]" : ""}${w.last_status ? `  last: ${w.last_status}` : ""}`);
      }
      return 0;
    }
    case "complete": {
      const ws = need(pos.shift(), "complete WS TEXT");
      const r = await chat.complete(ws, need(pos.join(" ") || undefined, "complete WS TEXT"));
      if (flags.json) { json(r); return 0; }
      for (const i of r.items) io.out(`${i.insert.trim().padEnd(24)} ${i.detail ?? ""}${i.description ? `  ${i.description}` : ""}`.trimEnd());
      return 0;
    }
  }
  return undefined;
}
