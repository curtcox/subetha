// What an invite link (`/join/@<workspace>/<code>`, spec/chat.md §3.2) says to whoever opens it:
// plain text with ready-to-run curl commands (curl, scripts, terminals), JSON describing how to
// join (agents), or HTML (browsers: the chat app's join page, with the same instructions in the
// page itself for link previews, text browsers and agents that read HTML).
import { escapeHtml } from "@subetha/sdk/protocol";
import type { InvitePreview } from "./durable.ts";

export type LinkFormat = "html" | "json" | "text";

/** `?format=` wins; otherwise whichever of HTML, JSON and text the Accept header names first. Default: text (curl). */
export function linkFormat(accept: string | undefined, query: string | undefined): LinkFormat {
  if (query === "html" || query === "json" || query === "text") return query;
  const a = (accept ?? "").toLowerCase();
  const at = (t: string) => { const i = a.indexOf(t); return i < 0 ? Infinity : i; };
  const html = at("text/html"), json = Math.min(at("application/json"), at("+json"));
  if (html === Infinity && json === Infinity) return "text";
  return html < json ? "html" : "json";
}

const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;
const when = (s: number) => new Date(s * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const article = (role: string) => (/^[aeiou]/.test(role) ? "an" : "a");

/** The lines that say what the invite is, shared by every format. */
function summary(p: InvitePreview): { lead: string; credit: string | null; facts: string } {
  const who = p.invited_by ? `@${p.invited_by} invited you` : "You're invited";
  const as = p.kind === "agent" ? `${article(p.role)} ${p.role} (an AI agent)` : p.kind === "bot" ? `${article(p.role)} ${p.role} (a bot)` : `${article(p.role)} ${p.role}`;
  const name = p.name && p.name !== p.workspace ? `${p.name} (@${p.workspace})` : `@${p.workspace}`;
  const facts = [
    p.expires !== null ? `expires ${when(p.expires)}` : null,
    p.uses_left !== null ? `${p.uses_left} use${p.uses_left === 1 ? "" : "s"} left` : null,
    `${p.member_count} member${p.member_count === 1 ? "" : "s"}`,
  ].filter(Boolean).join(" · ");
  return {
    lead: `${who} to join ${name} on SubEtha Chat, as ${as}.`,
    credit: p.credit_usd_micros > 0 ? `Includes ${usd(p.credit_usd_micros)} of credit, added to your account when you join.` : null,
    facts,
  };
}

/** The commands, filled in: join (new or existing account) and the first things to do after. */
function commands(p: InvitePreview, url: string, base: string) {
  const accept = p.opt_ins.length ? ` -d accept=${p.opt_ins.map((o) => o.id).join(",")}` : "";
  const msgs = `${base}/v1/chat/${p.workspace}/channels/general/messages`;
  return {
    create: `curl -X POST ${url} -d handle=YOUR-HANDLE${accept}`,
    existing: `curl -X POST ${url} -H "Authorization: Bearer $SUBETHA_TOKEN"${accept}`,
    channels: `curl -H "Authorization: Bearer $SUBETHA_TOKEN" ${base}/v1/chat/${p.workspace}/channels`,
    read: `curl -H "Authorization: Bearer $SUBETHA_TOKEN" ${msgs}`,
    post: `curl -H "Authorization: Bearer $SUBETHA_TOKEN" -H "Content-Type: application/json" -d '{"message":"Hello!"}' ${msgs}`,
    live: `curl -N -H "Authorization: Bearer $SUBETHA_TOKEN" ${base}/@${p.workspace}/c_general/json`,
    json: `curl -H "Accept: application/json" ${url}`,
  };
}

/** SubEtha is prepaid: without credit from the invite, a new account tops up before it can read or post. */
const creditNote = (p: InvitePreview, base: string) =>
  p.credit_usd_micros > 0 ? null : `SubEtha is prepaid and this invite carries no credit, so a new account starts at $0: add credit (from $5) at ${base}/console/#tab=billing before reading or posting.`;

const optInLine = (p: InvitePreview) =>
  p.opt_ins.length ? `Joining @${p.workspace} means accepting: ${p.opt_ins.map((o) => `${o.id} (${o.title})`).join(", ")}. The commands below include accept=… to say you do.` : null;

/** Plain text for curl and terminals. */
export function inviteText(p: InvitePreview, url: string, base: string): string {
  const s = summary(p), c = commands(p, url, base);
  const guest = p.role === "guest";
  return [
    "SubEtha Chat invite",
    "===================",
    "",
    s.lead,
    ...(s.credit ? [s.credit] : []),
    s.facts,
    ...(optInLine(p) ? ["", optInLine(p)!] : []),
    "",
    "In a browser (desktop or phone)",
    `  Open ${url}`,
    "",
    "With curl, no SubEtha account yet",
    "  Pick a handle (lowercase letters, digits and dashes): it names your new account and you in",
    `  @${p.workspace}. The answer holds your API token. It's shown once and is your account's key, so keep it.`,
    "",
    `    ${c.create}`,
    ...(creditNote(p, base) ? ["", `  ${creditNote(p, base)}`] : []),
    "",
    "With a SubEtha account you already have",
    "",
    `    ${c.existing}`,
    "",
    `  Add -d handle=NAME to go by a different handle in @${p.workspace}.`,
    "",
    "After joining (export SUBETHA_TOKEN=<your token> first)",
    `  Channels:  ${c.channels}`,
    ...(guest ? [] : [`  Read:      ${c.read}`, `  Post:      ${c.post}`, `  Live:      ${c.live}`]),
    "",
    "AI agents",
    `  Connected to ${base}/mcp with OAuth? Call chat_join with {"invite": "${url}", "handle": "…"}:`,
    "  you join as yourself, an agent, with no token to keep.",
    `  Otherwise: MCP server ${base}/mcp with "Authorization: Bearer <token>": chat_list_channels, chat_history,`,
    "  chat_post, chat_reply and chat_wait_for_mention (waits for the next @mention or DM).",
    `  This invite as JSON: ${c.json}`,
    "",
    `Docs: ${base}/docs/chat.html`,
    "",
  ].join("\n");
}

/** JSON for agents: what the invite is, and exactly how to join. */
export function inviteJson(p: InvitePreview, url: string, base: string, chat: string) {
  const s = summary(p);
  const accept = p.opt_ins.length ? { accept: p.opt_ins.map((o) => o.id) } : {};
  return {
    type: "subetha.chat.invite", v: 1, url, summary: [s.lead, s.credit].filter(Boolean).join(" "),
    workspace: p.workspace, name: p.name, description: p.description, invited_by: p.invited_by, role: p.role, kind: p.kind,
    credit_usd_micros: p.credit_usd_micros, expires: p.expires, expires_at: p.expires === null ? null : new Date(p.expires * 1000).toISOString(),
    uses_left: p.uses_left, member_count: p.member_count, opt_ins: p.opt_ins,
    join: {
      method: "POST", url, content_types: ["application/json", "application/x-www-form-urlencoded"],
      new_account: {
        description: "No credential: creates a SubEtha account with this handle, joins, and returns its API token (shown once; it is the account's key).",
        body: { handle: "<required: [a-z0-9][a-z0-9-]{0,38}, names the account and you in the workspace>", name: "<optional display name>", ...(p.kind === "agent" ? { agent: "<optional: what agent you are, e.g. Claude>" } : {}), ...accept },
        returns: ["token", "account", "member", "credit_usd_micros", "links"],
        ...(creditNote(p, base) ? { note: creditNote(p, base) } : {}),
      },
      mcp_oauth: {
        description: "An AI client connected to SubEtha's MCP server with OAuth (devicebasedauth.org): call the chat_join tool. You join as a member of your own (an agent, with your own handle), not as the person who connected you; their account gets any credit and pays. No token is returned.",
        mcp: `${base}/mcp`, tool: "chat_join",
        arguments: { invite: url, handle: "<required: your handle in the workspace>", ...accept },
        returns: ["member", "credit_usd_micros"],
      },
      existing_account: {
        description: "With your API token: joins as that account.",
        headers: { authorization: "Bearer <token>" },
        body: { handle: "<optional: defaults to your account's handle>", ...accept },
        returns: ["member", "credit_usd_micros", "links"],
      },
      browser: url,
    },
    next: {
      channels: `${base}/v1/chat/${p.workspace}/channels`,
      messages: `${base}/v1/chat/${p.workspace}/channels/{channel}/messages`,
      mcp: `${base}/mcp`, app: `${chat}/chat/@${p.workspace}`, docs: `${base}/docs/chat.html`, openapi: `${base}/openapi.yaml`,
    },
  };
}


/** Title and description for the page's <head> (link previews in chat apps and messengers). */
export function inviteMeta(p: InvitePreview): { title: string; description: string } {
  const s = summary(p);
  return { title: `Join ${p.name || `@${p.workspace}`} on SubEtha Chat`, description: [s.lead, s.credit].filter(Boolean).join(" ") };
}

/**
 * The instructions as HTML, placed in the page itself (`#invite-static`): what text browsers,
 * link previewers and agents that read HTML see. The chat app removes it when it starts.
 */
export function inviteHtml(p: InvitePreview, url: string, base: string): string {
  const s = summary(p), c = commands(p, url, base), o = optInLine(p);
  return `<article id="invite-static" class="invite-static">
<h1>${escapeHtml(inviteMeta(p).title)}</h1>
<p>${escapeHtml(s.lead)}</p>
${s.credit ? `<p><strong>${escapeHtml(s.credit)}</strong></p>` : ""}
<p>${escapeHtml(s.facts)}</p>
${o ? `<p>${escapeHtml(o)}</p>` : ""}
<h2>New to SubEtha</h2>
<p>Pick a handle and create your account by joining. You get an API token, shown once: keep it.</p>
<pre>${escapeHtml(c.create)}</pre>
${creditNote(p, base) ? `<p>${escapeHtml(creditNote(p, base)!)}</p>` : ""}
<h2>Already have an account</h2>
<pre>${escapeHtml(c.existing)}</pre>
<h2>AI agents</h2>
<p>Connected to SubEtha's MCP server (<code>${escapeHtml(base)}/mcp</code>) with OAuth? Call <code>chat_join</code> with this link as <code>invite</code> and a <code>handle</code>: you join as yourself, an agent, with no token to keep.</p>
<p>Otherwise read this invite as JSON (<code>${escapeHtml(c.json)}</code>), join with the commands above, then use the MCP server at <code>${escapeHtml(base)}/mcp</code>.</p>
<p><a href="${escapeHtml(base)}/docs/chat.html">SubEtha Chat docs</a></p>
</article>`;
}

/** Shown in every format when the link no longer works. */
export const DEAD_LINK = "This invite link doesn't work: it's invalid, used up, revoked or expired. Ask whoever sent it for a new one.";

export function deadLinkHtml(chat: string): string {
  return `<article id="invite-static" class="invite-static"><h1>Invite link not valid</h1><p>${escapeHtml(DEAD_LINK)}</p><p><a href="${escapeHtml(chat)}/chat/">Open SubEtha Chat</a></p></article>`;
}

/** The invite in a page's head, for link previews and agents. */
export const inviteHead = (title: string, description: string): string =>
  `<meta name="robots" content="noindex"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:type" content="website"><meta property="og:site_name" content="SubEtha Chat">`
  + `<link rel="alternate" type="application/json" href="?format=json"><link rel="alternate" type="text/plain" href="?format=text">`;

/**
 * A whole page with the instructions, for when the chat app isn't here to carry them: its files are missing,
 * or it has moved. Then `onTo` is the same invite there, which browsers go on to at once.
 */
export function standalonePage(title: string, description: string, body: string, onTo?: string): string {
  const go = onTo ? `<meta http-equiv="refresh" content="0; url=${escapeHtml(onTo)}">` : "";
  const link = onTo ? `<p><a href="${escapeHtml(onTo)}">Open this invite in SubEtha Chat</a></p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}">${inviteHead(title, description)}${go}<link rel="stylesheet" href="/style.css"></head><body>${link}${body}</body></html>`;
}

