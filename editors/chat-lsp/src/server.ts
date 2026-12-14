// subetha-chat-lsp (CHAT_PLAN.md §3.3): a language server for SubEtha Chat messages written in an
// editor. Completion of @mentions, #channels, :emoji:, /commands and /command arguments (from the
// relay's lookup API), signature help for commands, hover (a channel's description, a member's
// name, an emoji, a command), links that open permalinks, and diagnostics for channels, members
// and emoji the workspace doesn't have. Offsets come from the SDK's draft scanner, which uses the
// reference Markdown parser.
import {
  CompletionItemKind, DiagnosticSeverity, MarkupKind, TextDocumentSyncKind, TextDocuments,
  type CompletionItem, type Connection, type Diagnostic, type DocumentLink, type Hover,
  type InitializeResult, type ParameterInformation, type SignatureHelp,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  activeCommandArg, chatTokens, commandArgAt, completeCommandArgs, completionAt, emojiForShortcode,
  MENTION_KEYWORDS, searchSystemEmoji, SYSTEM_COMMANDS, type ChatToken,
} from "@subetha/sdk/chat";
import { WorkspaceData, type CommandInfo, type Settings, type Snapshot } from "./data.ts";

export interface ServerOptions {
  /** Settings when the client sends none (environment, the CLI's saved login). */
  defaults?: Settings;
  fetch?: typeof fetch;
  /** Diagnostics are published this long after the last change. */
  debounceMs?: number;
}

const KIND: Record<string, CompletionItemKind> = { mention: CompletionItemKind.Reference, channel: CompletionItemKind.Folder, emoji: CompletionItemKind.Value, command: CompletionItemKind.Function, command_arg: CompletionItemKind.EnumMember };
const KEYWORDS = new Set<string>(MENTION_KEYWORDS);
const md = (value: string) => ({ kind: MarkupKind.Markdown, value });
const esc = (s: string) => s.replace(/[\\`*_[\]<>#@:]/g, (c) => `\\${c}`);
const firstLine = (text: string) => { const nl = text.indexOf("\n"); const s = nl < 0 ? text : text.slice(0, nl); return s.endsWith("\r") ? s.slice(0, -1) : s; };

function argItemKind(insert: string): CompletionItemKind {
  if (insert.endsWith("=")) return CompletionItemKind.Property;
  if (insert.startsWith("#")) return CompletionItemKind.Folder;
  if (insert.startsWith("@")) return CompletionItemKind.Reference;
  return CompletionItemKind.EnumMember;
}

function commandInfo(name: string, snap: Snapshot | null): CommandInfo | null {
  const fromSnap = snap?.commands.get(name);
  if (fromSnap) return fromSnap;
  const sys = SYSTEM_COMMANDS.find((s) => s.name === name);
  return sys ? { name: sys.name, usage: sys.usage, description: sys.description, system: true } : null;
}

/** A channel reference's permalink, or null for one in another workspace we can't resolve. */
function permalinkOf(t: ChatToken, data: WorkspaceData): string | null {
  const ws = t.workspace ?? data.workspace;
  if (!ws || !t.channel) return null;
  return `${data.base}/chat/@${ws}/${t.channel}${t.id ? `/${t.id}` : ""}`;
}

export function startServer(connection: Connection, opts: ServerOptions = {}): void {
  const documents = new TextDocuments(TextDocument);
  const log = (s: string) => connection.console.log(s);
  let data = new WorkspaceData(opts.defaults ?? {}, log, opts.fetch);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const configure = (s: Settings | undefined) => {
    const merged: Settings = { ...opts.defaults };
    for (const k of ["url", "token", "workspace"] as const) if (typeof s?.[k] === "string" && s[k]) merged[k] = s[k];
    data = new WorkspaceData(merged, log, opts.fetch);
    for (const d of documents.all()) schedule(d);
  };

  connection.onInitialize((params): InitializeResult => {
    configure((params.initializationOptions ?? {}) as Settings);
    return {
      capabilities: {
        textDocumentSync: TextDocumentSyncKind.Incremental,
        completionProvider: { triggerCharacters: ["@", "#", ":", "/", " ", "="] },
        signatureHelpProvider: { triggerCharacters: [" "] },
        hoverProvider: true,
        documentLinkProvider: { resolveProvider: false },
      },
      serverInfo: { name: "subetha-chat-lsp", version: "0.0.1" },
    };
  });
  connection.onDidChangeConfiguration((p) => {
    const s = (p.settings as { subethaChat?: Settings } | null)?.subethaChat;
    if (s) configure(s);
  });

  connection.onCompletion(async (p): Promise<CompletionItem[]> => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc) return [];
    const text = doc.getText();
    const offset = doc.offsetAt(p.position);
    const at = completionAt(text, offset);
    if (!at) return [];
    const range = { start: doc.positionAt(at.start), end: doc.positionAt(at.end) };
    let req: string | { text: string; offset: number } | null = text.slice(at.start, offset);
    if (at.kind === "command_arg") {
      const line0 = firstLine(text);
      req = line0.length <= 20_000 ? { text: line0, offset } : null;
    }
    const r = req !== null ? await data.complete(req) : null;
    if (r) {
      return r.items.map((i, n) => ({
        label: i.label, kind: r.kind === "command_arg" ? argItemKind(i.insert) : (KIND[r.kind ?? ""] ?? CompletionItemKind.Text), filterText: i.insert.trim(), sortText: String(n).padStart(4, "0"),
        textEdit: { range, newText: i.insert }, ...(i.detail ? { detail: i.detail } : {}), ...(i.description ? { documentation: md(i.description) } : {}),
      }));
    }
    // Offline: system emoji and built-in command argument presets still complete.
    if (at.kind === "command_arg") {
      return completeCommandArgs(at, {}).map((i, n) => ({
        label: i.label, kind: argItemKind(i.insert), filterText: i.insert.trim(), sortText: String(n).padStart(4, "0"),
        textEdit: { range, newText: i.insert }, ...(i.detail ? { detail: i.detail } : {}), ...(i.description ? { documentation: md(i.description) } : {}),
      }));
    }
    if (at.kind !== "emoji") return [];
    return searchSystemEmoji(at.query, 50).map((e, n) => ({ label: `${e.emoji} :${e.name}:`, kind: CompletionItemKind.Value, filterText: `:${e.name}:`, sortText: String(n).padStart(4, "0"), textEdit: { range, newText: `:${e.name}:` } }));
  });

  connection.onSignatureHelp(async (p): Promise<SignatureHelp | null> => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc) return null;
    const at = commandArgAt(doc.getText(), doc.offsetAt(p.position));
    if (!at?.command) return null;
    const def = commandInfo(at.command, await data.snapshot());
    if (!def) return null;
    if (def.args) {
      const entries = Object.entries(def.args.properties);
      const req = new Set(def.args.required ?? []);
      const parameters: ParameterInformation[] = [];
      let label = `/${def.name}`;
      for (const [name, prop] of entries) {
        const piece = req.has(name) ? `<${prop.enum ? prop.enum.join("|") : name}>` : `[${prop.enum ? prop.enum.join("|") : name}]`;
        const start = label.length + 1;
        label += ` ${piece}`;
        const typeHint = prop.enum ? prop.enum.join(" | ") : prop.type;
        const docText = [`\`${name}\`: ${typeHint}${req.has(name) ? " (required)" : ""}`, prop.description ? esc(prop.description) : null].filter(Boolean).join("\n\n");
        parameters.push({ label: [start, label.length], documentation: md(docText) });
      }
      const info = activeCommandArg(at, def.args);
      const lastOpen = info.open.at(-1);
      const activeName = info.active ?? (lastOpen && def.args.properties[lastOpen]?.type === "string" && info.positionalBefore >= info.open.length ? lastOpen : null);
      const activeIdx = activeName ? entries.findIndex(([n]) => n === activeName) : -1;
      return {
        signatures: [{ label, documentation: md(esc(def.description)), parameters }],
        activeSignature: 0,
        ...(activeIdx >= 0 ? { activeParameter: activeIdx } : {}),
      };
    }
    const label = `/${def.name}${def.usage ? ` ${def.usage}` : ""}`;
    return { signatures: [{ label, documentation: md(esc(def.description)) }], activeSignature: 0 };
  });

  connection.onHover(async (p): Promise<Hover | null> => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc) return null;
    const text = doc.getText();
    const offset = doc.offsetAt(p.position);
    const t = chatTokens(text).find((x) => offset >= x.start && offset < x.end);
    const snap = await data.snapshot();
    if (t) {
      const range = { start: doc.positionAt(t.start), end: doc.positionAt(t.end) };
      const value = hoverText(t, snap, data);
      return value ? { contents: md(value), range } : null;
    }
    const cmdHover = commandHover(text, offset, snap);
    if (!cmdHover) return null;
    return { contents: md(cmdHover.value), range: { start: doc.positionAt(cmdHover.start), end: doc.positionAt(cmdHover.end) } };
  });

  connection.onDocumentLinks((p): DocumentLink[] => {
    const doc = documents.get(p.textDocument.uri);
    if (!doc) return [];
    return chatTokens(doc.getText()).flatMap((t) => {
      const target = t.kind === "channel" || t.kind === "message_ref" ? permalinkOf(t, data) : null;
      return target ? [{ range: { start: doc.positionAt(t.start), end: doc.positionAt(t.end) }, target, tooltip: t.kind === "message_ref" ? "Open the message in SubEtha" : `Open #${t.channel} in SubEtha` }] : [];
    });
  });

  const validate = async (doc: TextDocument) => {
    const snap = await data.snapshot();
    const diagnostics: Diagnostic[] = [];
    for (const t of chatTokens(doc.getText())) {
      const range = { start: doc.positionAt(t.start), end: doc.positionAt(t.end) };
      const add = (severity: DiagnosticSeverity, message: string, code: string) => diagnostics.push({ range, severity, message, source: "subetha", code });
      if (t.kind === "mention") {
        if (t.handle === "channel" || t.handle === "everyone") add(DiagnosticSeverity.Information, `@${t.handle} notifies everyone in the channel`, "broad-mention");
        else if (t.handle === "here") add(DiagnosticSeverity.Information, "@here notifies everyone active in the channel", "broad-mention");
        else if (snap && !snap.members.has(t.handle!)) add(DiagnosticSeverity.Warning, `@${t.handle} isn't a member of @${data.workspace}`, "unknown-member");
      } else if (t.kind === "channel" || t.kind === "message_ref") {
        if (snap && (!t.workspace || t.workspace === data.workspace) && !snap.channels.has(t.channel!)) {
          add(DiagnosticSeverity.Warning, `No channel #${t.channel} you can see in @${data.workspace} (readers who can't see it get "private channel")`, "unknown-channel");
        } else if (snap?.channels.get(t.channel!)?.archived) add(DiagnosticSeverity.Hint, `#${t.channel} is archived`, "archived-channel");
      } else if (t.kind === "emoji" && !emojiForShortcode(t.emoji!) && snap && !snap.emoji.has(t.emoji!)) {
        add(DiagnosticSeverity.Information, `:${t.emoji}: isn't an emoji in @${data.workspace}; it shows as text`, "unknown-emoji");
      }
    }
    connection.sendDiagnostics({ uri: doc.uri, version: doc.version, diagnostics });
  };
  const schedule = (doc: TextDocument) => {
    clearTimeout(timers.get(doc.uri));
    timers.set(doc.uri, setTimeout(() => { timers.delete(doc.uri); void validate(doc).catch((e) => log(`subetha-chat-lsp: ${(e as Error).message}`)); }, opts.debounceMs ?? 250));
  };
  documents.onDidChangeContent((e) => schedule(e.document));
  documents.onDidClose((e) => { clearTimeout(timers.get(e.document.uri)); connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] }); });

  documents.listen(connection);
  connection.listen();
}

function hoverText(t: ChatToken, snap: Snapshot | null, data: WorkspaceData): string | null {
  switch (t.kind) {
    case "mention": {
      if (KEYWORDS.has(t.handle!)) return t.handle === "here" ? "**@here** — notifies everyone active in the channel" : `**@${t.handle}** — notifies everyone in the channel`;
      const m = snap?.members.get(t.handle!);
      if (!m) return snap ? `**@${t.handle}** — not a member of @${data.workspace}` : null;
      return [`**@${m.handle}**${m.name ? ` · ${esc(m.name)}` : ""}`, [m.kind !== "human" ? m.kind : null, m.role !== "member" ? m.role : null, m.agent ? esc(m.agent) : null].filter(Boolean).join(" · ")].filter(Boolean).join("\n\n");
    }
    case "channel": case "message_ref": {
      const url = permalinkOf(t, data);
      const other = t.workspace && t.workspace !== data.workspace;
      const c = other ? undefined : snap?.channels.get(t.channel!);
      const head = t.kind === "message_ref" ? `A message in **#${t.workspace ? `@${t.workspace}/` : ""}${t.channel}**` : `**#${t.workspace ? `@${t.workspace}/` : ""}${t.channel}**`;
      const lines = [head + (c ? ` · ${c.private ? "private · " : ""}${c.member_count} member${c.member_count === 1 ? "" : "s"}${c.archived ? " · archived" : ""}` : "")];
      if (c?.topic_line) lines.push(`_${esc(c.topic_line)}_`);
      if (c?.description) lines.push(esc(c.description));
      if (!c && snap && !other) lines.push("No channel by that name that you can see.");
      if (url) lines.push(`[Open in SubEtha](${url})`);
      return lines.join("\n\n");
    }
    case "emoji": {
      const custom = snap?.emoji.get(t.emoji!);
      if (custom) return `![:${t.emoji}:](${custom.url}) \`:${t.emoji}:\` — custom emoji`;
      const e = emojiForShortcode(t.emoji!);
      return e ? `${e.emoji} \`:${e.name}:\`${e.names.length > 1 ? ` (also ${e.names.slice(1).map((n) => `\`:${n}:\``).join(", ")})` : ""}` : null;
    }
  }
}

function commandHover(text: string, offset: number, snap: Snapshot | null): { start: number; end: number; value: string } | null {
  const line0 = firstLine(text);
  if (offset > line0.length) return null;
  const m = /^\/([a-z][a-z0-9_-]*)(?=\s|$)/.exec(line0);
  if (!m) return null;
  const def = commandInfo(m[1]!, snap);
  if (!def) return null;
  if (offset < m[0].length) {
    const lines = [`**/${def.name}**${def.usage ? ` \`${def.usage}\`` : ""}${def.channel ? ` · #${def.channel}` : ""}`];
    if (def.description) lines.push(esc(def.description));
    if (def.args) {
      const req = new Set(def.args.required ?? []);
      const params = Object.entries(def.args.properties).map(([n, p]) => {
        const typeHint = p.enum ? p.enum.join(" | ") : p.type;
        return `- \`${n}\` (${typeHint}${req.has(n) ? ", required" : ""})${p.description ? ` — ${esc(p.description)}` : ""}`;
      });
      if (params.length) lines.push(params.join("\n"));
    }
    return { start: 0, end: m[0].length, value: lines.join("\n\n") };
  }
  if (!def.args) return null;
  const at = commandArgAt(line0, offset);
  if (!at || at.start >= at.end) return null;
  const req = new Set(def.args.required ?? []);
  let name: string | null = at.arg ?? null;
  let start = at.start, end = at.end;
  if (!name && line0[at.end - 1] === "=") {
    const k = line0.slice(at.start, at.end - 1);
    if (k in def.args.properties) { name = k; end = at.end - 1; }
  }
  if (!name) name = activeCommandArg(at, def.args).active;
  const prop = name ? def.args.properties[name] : undefined;
  if (!name || !prop) return null;
  const typeHint = prop.enum ? prop.enum.join(" | ") : prop.type;
  const lines = [`**${name}** · ${typeHint}${req.has(name) ? " · required" : ""}`];
  if (prop.description) lines.push(esc(prop.description));
  return { start, end, value: lines.join("\n\n") };
}
