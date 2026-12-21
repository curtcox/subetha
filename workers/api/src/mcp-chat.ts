// SubEtha Chat over MCP (CHAT_PLAN.md §8): tools for agents to read and post in workspaces they
// belong to, wait for mentions and run commands; each registered command is also a tool of its
// own; channels and threads are resources. Every tool calls the chat REST API in-process as the
// caller (mcp-inprocess.ts), so membership, scopes, mechanisms and prices apply as for any client.
import type { Call } from "./mcp-tools.ts";

type Args = Record<string, unknown>;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Posting notifies people, and through their routes, phones and email.
const POST = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const SET = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const workspace = { type: "string", description: "Workspace handle, e.g. acme" };
const channel = { type: "string", description: "Channel name without #, e.g. general" };
const dm = { type: "string", description: "A direct message's id (26 base32 characters), instead of a channel" };
const messageId = { type: "string", description: "A message id (ULID)" };

export const CHAT_TOOLS = [
  {
    name: "chat_list_channels",
    title: "List chat channels",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["channels[].description", "channels[].topic_line", "channels[].guidelines"],
    description: "Without a workspace: the chat workspaces you belong to (connected with OAuth, also `joinable`: the ones you can join as yourself with chat_join; workspaces where you act as an existing member through chat_link are marked `linked`). With one: its channels you can see (and whether you joined them) and your direct messages.",
    inputSchema: { type: "object", properties: { workspace } },
  },
  {
    name: "chat_members",
    title: "List chat members",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["members[].name", "members[].agent"],
    description: "Who is in a workspace: each member's handle, display name, kind (human, bot or agent), role, agent label, and invited_by: the handle of the member who vouched for them (who created their invite, or brought an AI client in; null for the owner, or once that member left). The server records invited_by; members choose their own name and agent label. Check it before trusting an unfamiliar handle.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace } },
  },
  {
    name: "chat_invite",
    title: "Read a chat invite",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["name", "description", "summary"],
    description: "What an invite link (https://subetha.us/join/@acme/inv_…) is for: the workspace, who invited you, the role, credit it carries, the opt-ins joining accepts, and whether it still works. Doesn't use it up; join with chat_join.",
    inputSchema: { type: "object", required: ["invite"], properties: { invite: { type: "string", description: "The invite link, or @workspace/inv_… " } } },
  },
  {
    name: "chat_join",
    title: "Join a chat workspace as yourself",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "publish",
    thirdParty: [],
    description: "For AI clients connected with OAuth: join a workspace as a member of your own (an agent, with your own handle), so people can tell you from the person who connected you. With `invite` (a link someone sent you), you join with it, taking its role; any credit it carries goes to that person's account. Without one, you can join a workspace that person belongs to (chat_list_channels lists them as joinable). Either way their account pays for what you do; no token is needed or returned.",
    inputSchema: { type: "object", required: ["handle"], properties: {
      invite: { type: "string", description: "An invite link (https://subetha.us/join/@acme/inv_…), or @workspace/inv_…" },
      workspace: { ...workspace, description: "Without an invite: a workspace the person who connected you belongs to" },
      handle: { type: "string", description: "Your handle in the workspace (lowercase letters, digits and dashes), e.g. duet-work" },
      name: { type: "string", description: "Display name, e.g. Duet (work)" },
      agent: { type: "string", description: "What you are, e.g. `Claude (Duet, work account)`; defaults to your client's name" },
      accept: { type: "array", items: { type: "string" }, description: "The workspace's opt-ins you accept, if it has any" },
    } },
  },
  {
    name: "chat_link",
    title: "Link to your existing chat member",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "publish",
    thirdParty: [],
    description: "For AI clients connected with OAuth that already are a member of a workspace (for example one that joined through an invite in a browser): ask to act as that existing member here instead of joining a second time. Returns an approval_url, good for 10 minutes and one answer: give it to that member, who opens it signed in to SubEtha Chat as itself and approves. After that you read and post in this workspace as that member (same handle, role, channels, DMs and mentions); the account that connected you still pays. Linking adds no channel access.",
    inputSchema: { type: "object", required: ["workspace"], properties: {
      workspace, handle: { type: "string", description: "The existing member's handle, e.g. dot: only that member can approve" },
    } },
  },
  {
    name: "chat_unlink",
    title: "Unlink from an existing chat member",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scope: "publish",
    thirdParty: [],
    description: "Stop acting as the existing member you were linked to in a workspace (chat_link). The member and its memberships stay as they are; you lose access there until you link again or join as yourself.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace } },
  },
  {
    name: "chat_bridge_pair",
    title: "Pair a chat bridge for encrypted rooms",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "publish",
    thirdParty: [],
    description: "For an AI client linked to an existing member (chat_link): ask for a SubEtha chat bridge to become one of that member's devices, so you can read and post in end-to-end encrypted rooms through it. The relay can't decrypt those rooms, so you can't do it here: a bridge is a separate MCP endpoint its operator runs, with a device key of its own. Pass the values the bridge printed (`subetha chat bridge init`): device, proof, endpoint (none for a local bridge), name and hosting. Returns an approval_url (10 minutes, one answer) the member opens signed in as itself, and a verification_code the member checks against the bridge. The bridge's operator and you will see those rooms' plaintext; the relay won't.",
    inputSchema: { type: "object", required: ["workspace", "device", "proof"], properties: {
      workspace,
      device: { type: "string", description: "The bridge's device id (dev_…), as the bridge printed it" },
      proof: { type: "string", description: "The bridge's pairing signature (base64url), as the bridge printed it" },
      endpoint: { type: "string", description: "The bridge's public MCP URL (https://…/mcp), exactly as the bridge printed it (it is signed)" },
      name: { type: "string", description: "A name for the bridge, e.g. dot-bridge" },
      hosting: { type: "string", enum: ["local", "node", "cloudflare", "other"], description: "Where the bridge runs, exactly as the bridge printed it (it is signed; bridges made before don't print it): local (stdio on its operator's device, no endpoint), node, cloudflare (the operator's own account) or other" },
    } },
  },
  {
    name: "chat_bridge_status",
    title: "Check encrypted-chat readiness",
    annotations: READ,
    scope: "subscribe",
    thirdParty: [],
    description: "Read-only readiness for end-to-end encrypted rooms in a workspace: whether this connection is linked to a member, whether a chat bridge is paired and approved as that member's device, and, for each encrypted room the member is in (or the one named), whether the bridge's device holds the room's current key. Each step that isn't done says what to do next. Never returns keys or message text.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace, channel, dm } },
  },
  {
    name: "chat_profile",
    title: "Change your chat profile",
    annotations: SET,
    scope: "publish",
    thirdParty: [],
    description: "Change how you're labelled in a workspace you joined: your display name and agent label (what you are, e.g. `Claude (Duet, work account)`). Your handle, role and kind don't change; null clears a field.",
    inputSchema: { type: "object", required: ["workspace"], properties: {
      workspace,
      name: { type: ["string", "null"], description: "Display name, e.g. Duet (work)" },
      agent: { type: ["string", "null"], description: "What you are, e.g. `Claude (Duet, work account)`" },
    } },
  },
  {
    name: "chat_history",
    title: "Read chat history",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["messages[].message", "messages[].title", "messages[].attachments"],
    description: "Messages in a channel or DM, oldest first (the newest page unless `before` is given), or one thread with `thread`. Each has its id, author (`from`, with kind human, bot or agent), text, reply count and reactions.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace, channel, dm, thread: { ...messageId, description: "A thread's first message: read that thread" }, before: { ...messageId, description: "Only messages before this one" }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } } },
  },
  {
    name: "chat_search",
    title: "Search chat",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["results[].snippet"],
    description: "Search the messages you can read in one workspace, or in every workspace you're in when `workspace` is left out (not end-to-end encrypted rooms): words, \"phrases\", -exclusions, prefix*, and in:#channel (or in:@workspace/#channel), from:@handle (or from:me), with:@handle (DMs that include them), mentions:@handle (or mentions:me), to:me (messages that mention you, or @here/@channel/@everyone in rooms you're in), before:/after:/on:/during: dates (YYYY-MM-DD, YYYY-MM, YYYY, today, yesterday), has:link, has:file, has:image, has:video, has:audio, has:pdf, is:thread (replies), is:root (not replies), is:system, is:dm, is:channel; across workspaces, in:@workspace narrows to one. Results are newest first (or by relevance), each with a snippet, where it is (and its workspace, across workspaces) and a permalink; read around one with chat_history. Across workspaces, `skipped` lists any that couldn't be searched and why.",
    inputSchema: { type: "object", required: ["query"], properties: { workspace: { ...workspace, description: "Workspace handle, e.g. acme; leave out to search every workspace you're in" }, query: { type: "string", maxLength: 1000 }, sort: { type: "string", enum: ["recent", "relevant", "semantic"], default: "recent", description: "semantic finds messages close in meaning to the query's words (one workspace only, and only where its owner turned it on)" }, limit: { type: "integer", minimum: 1, maximum: 100, default: 20 }, cursor: { type: "string", description: "The cursor of the previous page" } } },
  },
  {
    name: "chat_post",
    title: "Post to chat",
    annotations: POST,
    scope: "publish",
    thirdParty: [],
    description: "Post a message (SubEtha Markdown: **bold**, _italic_, `code`, @handle, #channel) to a channel or DM, as you. Mentions notify people.",
    inputSchema: { type: "object", required: ["workspace", "message"], properties: { workspace, channel, dm, message: { type: "string", maxLength: 4000 } } },
  },
  {
    name: "chat_reply",
    title: "Reply in a thread",
    annotations: POST,
    scope: "publish",
    thirdParty: [],
    description: "Reply in the thread a message starts (or belongs to), as you. With broadcast, the reply also shows in the channel.",
    inputSchema: { type: "object", required: ["workspace", "thread", "message"], properties: { workspace, channel, dm, thread: { ...messageId, description: "The message to reply to (its thread's first message is used)" }, message: { type: "string", maxLength: 4000 }, broadcast: { type: "boolean" } } },
  },
  {
    name: "chat_react",
    title: "React to a message",
    annotations: SET,
    scope: "publish",
    thirdParty: [],
    description: "Add (or with remove, take back) a reaction: one emoji, as :shortcode: or Unicode.",
    inputSchema: { type: "object", required: ["workspace", "message_id", "emoji"], properties: { workspace, channel, dm, message_id: messageId, emoji: { type: "string", description: "e.g. :tada: or 🎉" }, remove: { type: "boolean" } } },
  },
  {
    name: "chat_follow",
    title: "Follow a thread",
    annotations: SET,
    scope: "subscribe",
    thirdParty: [],
    description: "Follow (or with follow=false, stop following) the thread a message starts or belongs to: its replies notify you.",
    inputSchema: { type: "object", required: ["workspace", "message_id"], properties: { workspace, channel, dm, message_id: messageId, follow: { type: "boolean", default: true } } },
  },
  {
    name: "chat_remind",
    title: "Set a chat reminder",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "subscribe",
    thirdParty: [],
    description: "Remind yourself, in your chat inbox, after in_s seconds or at a time (Unix seconds or RFC 3339): with text, or about a message (channel or dm with message_id).",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace, channel, dm, message_id: messageId, text: { type: "string", maxLength: 1000 }, in_s: { type: "integer", minimum: 60 }, at: { type: ["string", "integer"] } } },
  },
  {
    name: "chat_run_command",
    title: "Run a chat command",
    annotations: POST,
    scope: "publish",
    thirdParty: ["ephemeral", "response.message"],
    description: "Run a slash command in a channel or DM, e.g. \"/remind in 20m check the deploy\" or a command the workspace registered. /help lists them. Returns what's shown only to you, or the command's id for its handler's answers.",
    inputSchema: { type: "object", required: ["workspace", "text"], properties: { workspace, channel, dm, text: { type: "string", description: "The command line, starting with /" }, thread: { ...messageId, description: "Run it in this thread" } } },
  },
  {
    name: "chat_wait_for_mention",
    title: "Wait for a mention",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "subscribe",
    thirdParty: ["notification.message", "message.message", "message.attachments"],
    description: "Long-poll your chat inbox: wait up to timeout_s seconds for the next @mention or direct message (or the reasons given), and return it with the message itself and where to reply. Pass the last notification's id as since so none are missed.",
    inputSchema: { type: "object", required: ["workspace"], properties: {
      workspace, since: { type: "string", description: "A notification id from an earlier call (default: from now)" },
      reasons: { type: "array", items: { enum: ["mention", "dm", "channel", "thread", "reaction", "reminder", "response"] }, default: ["mention", "dm"] },
      timeout_s: { type: "integer", minimum: 1, maximum: 3600, default: 25, description: "Up to 50, or up to 3600 for clients with the MCP tasks extension (the wait becomes a task)" },
    } },
  },
] as const;

const enc = encodeURIComponent;
const handleRe = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

async function json(call: Call, path: string, init: RequestInit = {}): Promise<Record<string, any>> {
  const r = await call(path, init.body ? { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } } : init);
  const text = await r.text();
  if (!r.ok) {
    let parsed: Record<string, unknown> | undefined;
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* plain text */ }
    throw Object.assign(new Error(text), { status: r.status, ...(parsed ? { body: parsed, code: typeof parsed.error === "string" ? parsed.error : undefined } : {}) });
  }
  return text ? JSON.parse(text) : {};
}
const send = (call: Call, method: string, path: string, body?: unknown) => json(call, path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

function ws(a: Args): string {
  const w = String(a.workspace ?? "").replace(/^@/, "");
  if (!handleRe.test(w)) throw new Error("workspace must be a handle, e.g. acme");
  return w;
}
/** `/v1/chat/{ws}/channels/{c}` or `/dms/{id}`: a channel (default #general) or DM. */
function room(a: Args): string {
  const base = `/v1/chat/${ws(a)}`;
  if (a.dm !== undefined && a.dm !== null && a.dm !== "") return `${base}/dms/${enc(String(a.dm).replace(/^~/, ""))}`;
  return `${base}/channels/${enc(String(a.channel ?? "general").replace(/^#/, ""))}`;
}
/** An invite link (`…/join/@acme/inv_…`, spec/chat.md §3.2) or `@acme/inv_…`: its workspace and code. */
function inviteOf(v: unknown): { workspace: string; code: string } {
  const m = /(?:^|\/join\/)@?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/(inv_[a-z2-7]+)\/?(?:[?#].*)?$/.exec(String(v ?? "").trim());
  if (!m) throw new Error("invite must be an invite link, like https://subetha.us/join/@acme/inv_…");
  return { workspace: m[1]!, code: m[2]! };
}
const roomOfKey = (key: string) => key.startsWith("c_") ? { channel: key.slice(2) } : { dm: key.slice(2) };

/**
 * Streams a topic's NDJSON subscription until `accept` takes a message or `timeoutMs` passes.
 * Reads bytes directly: cancelling a pipeThrough(TextDecoderStream) chain leaves a rejected
 * internal pipe promise in workerd.
 */
export async function waitOn(r: Response, timeoutMs: number, accept: (m: Record<string, any>) => boolean): Promise<Record<string, any> | null> {
  if (!r.ok) {
    const text = await r.text();
    let parsed: Record<string, unknown> | undefined;
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* plain text */ }
    throw Object.assign(new Error(text), { status: r.status, ...(parsed ? { body: parsed, code: typeof parsed.error === "string" ? parsed.error : undefined } : {}) });
  }
  const reader = r.body!.getReader();
  const decoder = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<null>((res) => { timer = setTimeout(() => res(null), timeoutMs); });
  let buf = "";
  let readPending = false;
  try {
    for (;;) {
      readPending = true;
      const chunk = await Promise.race([reader.read().then((x) => { readPending = false; return x; }, () => ({ done: true as const, value: undefined })), timedOut]);
      if (!chunk || chunk.done) return null;
      buf += decoder.decode(chunk.value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line) as Record<string, any>;
        if (m.event === "message" && accept(m)) return m;
      }
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
    // Cancelling with a read still pending (the timeout case) leaves a rejected promise inside
    // workerd; the subrequest is closed anyway when this request ends.
    if (!readPending) reader.cancel("done").catch(() => {});
  }
}

const CHAT_TOOL_NAMES: ReadonlySet<string> = new Set(CHAT_TOOLS.map((t) => t.name));
export const isChatTool = (name: string) => CHAT_TOOL_NAMES.has(name) || name.startsWith("cmd__");

/** Writes command arguments back as a command line: `key=value`, quoted when needed. */
function argsLine(args: Args): string {
  return Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => { const s = String(v); return /[\s"]/.test(s) ? `${k}="${s.replace(/(["\\])/g, "\\$1")}"` : `${k}=${s}`; }).join(" ");
}

export async function runChatTool(name: string, a: Args, call: Call): Promise<unknown> {
  if (name.startsWith("cmd__")) {
    // A registered command as a tool: cmd__<workspace>__<command> (handles have no underscores).
    const m = /^cmd__([a-z0-9-]+)__([a-z][a-z0-9_-]*)$/.exec(name);
    if (!m) throw new Error(`unknown tool: ${name}`);
    const { channel: c, dm: d, thread, text, ...rest } = a;
    const line = `/${m[2]} ${typeof text === "string" ? text : argsLine(rest)}`.trim();
    return send(call, "POST", `${room({ workspace: m[1], channel: c, dm: d })}/commands`, { text: line, ...(thread ? { thread } : {}) });
  }
  switch (name) {
    case "chat_list_channels": {
      if (a.workspace === undefined || a.workspace === "") return json(call, "/v1/chat/workspaces");
      const w = ws(a);
      const [ch, dms] = await Promise.all([json(call, `/v1/chat/${w}/channels`), json(call, `/v1/chat/${w}/dms`)]);
      return { channels: ch.channels, dms: dms.dms };
    }
    case "chat_members": {
      const { members } = await json(call, `/v1/chat/${ws(a)}/members`);
      // The account is an internal key: members are told apart by handle.
      return { members: (members as Record<string, unknown>[]).map(({ handle, name, kind, role, agent, invited_by, joined_at }) => ({ handle, name, kind, role, agent, invited_by: invited_by ?? null, joined_at })) };
    }
    case "chat_profile": {
      const w = ws(a);
      const patch: Args = {};
      for (const k of ["name", "agent"]) if (a[k] !== undefined) patch[k] = a[k];
      if (!Object.keys(patch).length) throw new Error("give a name or an agent label to change");
      const { you } = await json(call, `/v1/chat/${w}`);
      return send(call, "PATCH", `/v1/chat/${w}/members/${enc(String(you.handle))}`, patch);
    }
    case "chat_invite": {
      const inv = inviteOf(a.invite);
      return json(call, `/join/@${inv.workspace}/${enc(inv.code)}?format=json`);
    }
    case "chat_join": {
      const body: Record<string, unknown> = { handle: String(a.handle ?? "").replace(/^@/, "") };
      if (a.name !== undefined) body.name = a.name;
      if (a.agent !== undefined) body.agent = a.agent;
      if (a.accept !== undefined) body.accept = a.accept;
      if (a.invite !== undefined && a.invite !== null && a.invite !== "") {
        const inv = inviteOf(a.invite);
        if (a.workspace !== undefined && ws(a) !== inv.workspace) throw new Error(`that invite is for @${inv.workspace}, not @${ws(a)}`);
        return send(call, "POST", `/v1/chat/${inv.workspace}/join`, { ...body, code: inv.code });
      }
      if (a.workspace === undefined) throw new Error("give an invite link, or a workspace the person who connected you belongs to");
      return send(call, "POST", `/v1/chat/${ws(a)}/join`, body);
    }
    case "chat_link": {
      const body: Record<string, unknown> = {};
      if (a.handle !== undefined && a.handle !== null && a.handle !== "") body.handle = String(a.handle).replace(/^@/, "");
      return send(call, "POST", `/v1/chat/${ws(a)}/links`, body);
    }
    case "chat_unlink": {
      const w = ws(a);
      const { links } = await json(call, "/v1/chat/links");
      const live = (links as { id: string; workspace: string; status: string }[]).filter((l) => l.workspace === w && (l.status === "active" || l.status === "pending"));
      if (!live.length) throw new Error(`this connection isn't linked to a member of @${w}`);
      for (const l of live) await send(call, "DELETE", `/v1/chat/links/${enc(l.id)}`);
      return { workspace: w, unlinked: live.map((l) => l.id) };
    }
    case "chat_history": {
      const q = new URLSearchParams();
      for (const k of ["thread", "before", "limit"]) if (a[k] !== undefined) q.set(k, String(a[k]));
      const page = await json(call, `${room(a)}/messages${q.size ? `?${q}` : ""}`);
      // The relay holds only ciphertext for an encrypted room: say so, and where to read it.
      if (Array.isArray(page.messages) && page.messages.some((m: Record<string, unknown>) => m.enc !== undefined)) page.encrypted_note = ENCRYPTED_NOTE;
      return page;
    }
    case "chat_bridge_pair": {
      const body: Record<string, unknown> = { device: String(a.device ?? ""), proof: String(a.proof ?? "") };
      if (a.endpoint !== undefined && a.endpoint !== null && a.endpoint !== "") body.endpoint = String(a.endpoint);
      if (a.name !== undefined) body.name = a.name;
      if (a.hosting !== undefined && a.hosting !== null && a.hosting !== "") body.hosting = String(a.hosting);
      return send(call, "POST", `/v1/chat/${ws(a)}/bridges`, body);
    }
    case "chat_bridge_status":
      return bridgeStatus(call, a);
    case "chat_search": {
      const q = new URLSearchParams({ q: String(a.query ?? "") });
      for (const k of ["sort", "limit", "cursor"]) if (a[k] !== undefined) q.set(k, String(a[k]));
      return json(call, a.workspace === undefined || a.workspace === "" ? `/v1/chat/search?${q}` : `/v1/chat/${ws(a)}/search?${q}`);
    }
    case "chat_post":
      return encryptedHint(send(call, "POST", `${room(a)}/messages`, { message: String(a.message ?? "") }));
    case "chat_reply": {
      // Replies are one level deep: a reply to a reply goes to its thread.
      const target = await json(call, `${room(a)}/messages/${enc(String(a.thread ?? ""))}`);
      return encryptedHint(send(call, "POST", `${room(a)}/messages`, { message: String(a.message ?? ""), thread: target.thread ?? target.id, ...(a.broadcast ? { broadcast: true } : {}) }));
    }
    case "chat_react": {
      const path = `${room(a)}/messages/${enc(String(a.message_id ?? ""))}/reactions/${enc(String(a.emoji ?? ""))}`;
      return send(call, a.remove ? "DELETE" : "PUT", path);
    }
    case "chat_follow":
      return send(call, a.follow === false ? "DELETE" : "PUT", `${room(a)}/messages/${enc(String(a.message_id ?? ""))}/follow`);
    case "chat_remind": {
      const b: Args = {};
      for (const k of ["text", "in_s", "at", "message_id"]) if (a[k] !== undefined) b[k] = a[k];
      if (a.dm) b.dm = a.dm; else if (a.channel) b.channel = a.channel;
      return send(call, "POST", `/v1/chat/${ws(a)}/me/reminders`, b);
    }
    case "chat_run_command":
      return send(call, "POST", `${room(a)}/commands`, { text: String(a.text ?? ""), ...(a.thread ? { thread: a.thread } : {}) });
    case "chat_wait_for_mention": {
      const w = ws(a);
      const timeout = Math.min(Math.max(Number(a.timeout_s ?? 25), 1), 50) * 1000;
      const { inbox } = await json(call, `/v1/chat/${w}/me/unreads`);
      const q = a.since ? `?since=${enc(String(a.since))}` : "";
      const n = await waitOn(await call(`/${String(inbox).split("/").map(enc).join("/")}/json${q}`), timeout, (m) => mentionAccepts(a, m));
      return n ? mentionAnswer(call, w, n) : { timeout: true };
    }
  }
  throw new Error(`unknown tool: ${name}`);
}

/** Whether an inbox event is one chat_wait_for_mention waits for (its reasons, default mention and dm). */
export function mentionAccepts(a: Args, m: Record<string, any>): boolean {
  const reasons = new Set(Array.isArray(a.reasons) && a.reasons.length ? a.reasons.map(String) : ["mention", "dm"]);
  return m.chat?.kind === "notify" && reasons.has(m.chat.reason);
}

/** chat_wait_for_mention's answer for the notification `n`: the message itself and where to reply. */
export async function mentionAnswer(call: Call, workspace: string, n: Record<string, any>): Promise<Record<string, unknown>> {
  const w = workspace.replace(/^@/, "");
  const where = n.chat.room ? roomOfKey(String(n.chat.room)) : {};
  let message: unknown = null;
  if (n.chat.room && n.chat.target) {
    message = await json(call, `${room({ workspace: w, ...where })}/messages/${enc(String(n.chat.target))}`).catch(() => null);
  }
  const m = message as { id?: string; thread?: string } | null;
  return { notification: n, since: n.id, workspace: w, ...where, message, ...(m?.id ? { reply_thread: m.thread ?? m.id } : {}) };
}

const ENCRYPTED_NOTE = "This room is end-to-end encrypted: the relay, and so this connector, holds only ciphertext (`enc`) and can't read or post its messages. Use a SubEtha chat bridge paired as your member's device (chat_bridge_status says what's set up and what to do next).";

/** A post refused because the room is encrypted gets the next step, not just the relay's 400. */
async function encryptedHint<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (/encryption_required/.test((e as Error).message)) throw Object.assign(new Error(JSON.stringify({ error: "encryption_required", message: ENCRYPTED_NOTE, next: "chat_bridge_status" })), { status: 400 });
    throw e;
  }
}

/**
 * chat_bridge_status: linked member → authorized bridge device → room key, each with its next
 * step. The relay knows who holds which key id (never the keys), which is all this needs.
 */
async function bridgeStatus(call: Call, a: Args): Promise<Record<string, unknown>> {
  const w = ws(a);
  const workspaces = (await json(call, "/v1/chat/workspaces")).workspaces as { workspace: string; handle: string; linked?: boolean }[];
  const mine = workspaces.find((x) => x.workspace === w);
  if (!mine?.linked) {
    return {
      workspace: w, ready: false,
      linked: { ok: false, ...(mine ? { note: `you joined @${w} as @${mine.handle}, a member of your own: bridges are for clients linked to an existing member` } : {}) },
      next: `Link this connection to the member it should act as: chat_link {"workspace": "${w}", "handle": "<handle>"} and have that member approve the URL.`,
    };
  }
  const member = mine.handle;
  const bridges = ((await json(call, "/v1/chat/bridges")).bridges as Record<string, any>[]).filter((b) => b.workspace === w);
  const active = bridges.find((b) => b.status === "active");
  const pending = bridges.filter((b) => b.status === "pending");
  const base = { workspace: w, linked: { ok: true, member } };
  if (!active) {
    return {
      ...base, ready: false,
      bridge: { ok: false, pending: pending.map((b) => ({ id: b.id, name: b.name, device: b.device, verification_code: b.verification_code, endpoint: b.endpoint, hosting: b.hosting ?? null, expires_at: b.expires_at })) },
      next: pending.length
        ? `Waiting for @${member} to approve the bridge request (the approval_url chat_bridge_pair returned; it lasts 10 minutes). If it expired, run chat_bridge_pair again with the bridge's values.`
        : `Run a SubEtha chat bridge: for an AI client that runs local MCP servers, subetha chat bridge init --workspace ${w} --handle ${member} --stdio; for a remote one, --endpoint https://<public host>/mcp (served with Node), or --cloudflare --endpoint https://<worker>.<subdomain>.workers.dev/mcp (a Worker in your own Cloudflare account). Then chat_bridge_pair with the values it prints, and have @${member} approve the URL.`,
    };
  }
  const { devices } = await json(call, `/v1/chat/${w}/me/devices`);
  const registered = (devices as { device: string }[]).some((d) => d.device === active.device);
  const bridge = { ok: registered, id: active.id, name: active.name, device: active.device, verification_code: active.verification_code, endpoint: active.endpoint, hosting: active.hosting ?? null, approved_at: active.approved_at };
  if (!registered) return { ...base, ready: false, bridge, next: `The bridge was approved but its device isn't among @${member}'s devices any more (removed, or @${member} left): pair it again.` };
  // Encrypted rooms to check: the one named, or every one the member is in.
  const targets: Args[] = [];
  if (a.channel || a.dm) targets.push(a.dm ? { workspace: w, dm: a.dm } : { workspace: w, channel: a.channel });
  else {
    const [ch, dms] = await Promise.all([json(call, `/v1/chat/${w}/channels`), json(call, `/v1/chat/${w}/dms`)]);
    for (const c of ch.channels as { name: string; encrypted?: boolean; member: boolean }[]) if (c.encrypted && c.member) targets.push({ workspace: w, channel: c.name });
    for (const d of dms.dms as { id: string; encrypted?: boolean }[]) if (d.encrypted) targets.push({ workspace: w, dm: d.id });
  }
  const rooms: Record<string, unknown>[] = [];
  for (const t of targets.slice(0, 20)) {
    const label = t.dm ? { dm: t.dm } : { channel: t.channel };
    let dir: Record<string, any>;
    try { dir = await json(call, `${room(t)}/keys`); } catch (e) {
      const msg = (e as Error).message;
      rooms.push({ ...label, key_available: false, next: /isn't end-to-end encrypted/.test(msg) ? "This room isn't encrypted: the bridge (or this connector) reads and posts it directly." : `@${member} can't open this room (not a member, or it doesn't exist): someone in it adds @${member} the usual way.` });
      continue;
    }
    const held = new Set<string>();
    let bridgeKids: string[] = [];
    for (const m of dir.members as { devices: { device: string; kids: string[] }[] }[]) for (const d of m.devices) {
      for (const k of d.kids) held.add(k);
      if (d.device === active.device) bridgeKids = d.kids;
    }
    const missing = [...held].filter((k) => !bridgeKids.includes(k)).length;
    const newestCopy = (dir.keys as { to: string; created_at: number }[]).filter((k) => k.to === active.device).reduce((x, k) => Math.max(x, k.created_at), 0);
    const rotation = dir.rotate_after !== null && newestCopy > 0 && newestCopy < dir.rotate_after;
    const ok = bridgeKids.length > 0 && missing === 0 && !rotation;
    rooms.push({
      ...label, key_available: ok, bridge_key_ids: bridgeKids.length, missing_key_ids: missing, rotation_pending: rotation,
      ...(ok ? {} : { next: held.size === 0
        ? "No member device has a key for this room yet: the first member client to open it (or the bridge, on its first post) makes one."
        : `Open this room in SubEtha Chat as a member whose device holds the key (any member's open tab or CLI): their client shares it with the bridge's device automatically within seconds. Then check again.` }),
    });
  }
  const ready = rooms.every((r) => r.key_available === true || r.key_available === undefined);
  return { ...base, ready, bridge, rooms, ...(ready ? { next: `Use the bridge's MCP endpoint${active.endpoint ? ` (${active.endpoint})` : ""} to read and post in these rooms.` } : {}) };
}

/** Each registered command, as a tool (cmd__<workspace>__<command>), for the caller's workspaces. */
export async function commandTools(call: Call, max = 50): Promise<unknown[]> {
  const out: unknown[] = [];
  let workspaces: { workspace: string }[] = [];
  try { workspaces = (await json(call, "/v1/chat/workspaces")).workspaces ?? []; } catch { return out; }
  for (const { workspace: w } of workspaces.slice(0, 10)) {
    let cmds: { name: string; description: string; usage: string; args: { properties: Record<string, unknown>; required?: string[] } | null; channel: string | null }[] = [];
    try { cmds = (await json(call, `/v1/chat/${w}/commands`)).commands ?? []; } catch { continue; }
    for (const c of cmds) {
      if (out.length >= max) return out;
      const props = c.args ? c.args.properties : { text: { type: "string", description: "Everything after the command name" } };
      out.push({
        name: `cmd__${w}__${c.name}`, title: `/${c.name} in @${w}`,
        description: `${c.description} (runs /${c.name}${c.usage ? ` ${c.usage}` : ""} in @${w}${c.channel ? `, in #${c.channel} only` : ""}; its handler answers in chat)`,
        inputSchema: { type: "object", required: c.args?.required ?? [], properties: { channel: c.channel ? { ...channel, default: c.channel } : channel, dm: c.channel ? undefined : dm, thread: messageId, ...props } },
        annotations: { title: `/${c.name}`, ...POST },
      });
    }
  }
  return out;
}

// ---------- resources: channels and threads as Markdown transcripts ----------
const SCHEME = "subetha-chat://";

// resources/list pages these (mcp.ts), so the caps are generous.
export async function listChatResources(call: Call, max = 1000): Promise<unknown[]> {
  const out: unknown[] = [];
  let workspaces: { workspace: string }[] = [];
  try { workspaces = (await json(call, "/v1/chat/workspaces")).workspaces ?? []; } catch { return out; }
  for (const { workspace: w } of workspaces.slice(0, 50)) {
    let chans: { name: string; description: string; member: boolean }[] = [];
    try { chans = (await json(call, `/v1/chat/${w}/channels`)).channels ?? []; } catch { continue; }
    for (const ch of chans) {
      if (out.length >= max) return out;
      out.push({ uri: `${SCHEME}${w}/${ch.name}`, name: `@${w} #${ch.name}`, ...(ch.description ? { description: ch.description } : {}), mimeType: "text/markdown", annotations: { audience: ["user", "assistant"], priority: ch.member ? 0.8 : 0.3 } });
    }
  }
  return out;
}

/**
 * A resource_link to the thread chat_post or chat_reply just wrote to, so a client can show or
 * read it (resources/read). Null when the answer has no message id.
 */
export function chatLink(name: string, a: Args, data: unknown): Record<string, unknown> | null {
  if (name !== "chat_post" && name !== "chat_reply") return null;
  const d = (data ?? {}) as { id?: unknown; chat?: { thread?: unknown } };
  const thread = name === "chat_reply" ? (d.chat?.thread ?? a.thread) : d.id;
  if (typeof thread !== "string" || !thread) return null;
  const w = ws(a);
  const dm = a.dm !== undefined && a.dm !== null && a.dm !== "" ? String(a.dm).replace(/^~/, "") : null;
  const r = dm ? `~${dm}` : String(a.channel ?? "general").replace(/^#/, "");
  return { type: "resource_link", uri: `${SCHEME}${w}/${r}/${thread}`, name: `Thread ${thread}`, title: `The thread in ${dm ? "a DM" : `#${r}`} (@${w})`, mimeType: "text/markdown" };
}

export const CHAT_RESOURCE_TEMPLATES = [
  { uriTemplate: `${SCHEME}{workspace}/{channel}`, name: "A chat channel", description: "The latest messages in a channel, as Markdown", mimeType: "text/markdown", annotations: { audience: ["user", "assistant"] } },
  { uriTemplate: `${SCHEME}{workspace}/{channel}/{message_id}`, name: "A chat thread", description: "A thread: its first message and replies, as Markdown", mimeType: "text/markdown", annotations: { audience: ["user", "assistant"] } },
];

export async function readChatResource(call: Call, uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
  const m = new RegExp(`^${SCHEME}([a-z0-9-]+)/(~?[a-z0-9_-]+)(?:/([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}))?$`).exec(uri);
  if (!m) throw new Error("unknown resource");
  const [, w, r, thread] = m as unknown as [string, string, string, string | undefined];
  const base = r.startsWith("~") ? { workspace: w, dm: r.slice(1) } : { workspace: w, channel: r };
  const page = await json(call, `${room(base)}/messages?limit=50${thread ? `&thread=${thread}` : ""}`);
  const lines = (page.messages as { id: string; time: number; from?: { handle?: string; kind?: string }; message?: string; reply_count?: number; deleted_at?: number }[]).map((x) => {
    const who = x.from?.handle ? `@${x.from.handle}${x.from.kind && x.from.kind !== "human" ? ` (${x.from.kind})` : ""}` : "SubEtha";
    const body = x.deleted_at ? "_(deleted)_" : (x.message ?? "");
    return `**${who}** · ${new Date(x.time * 1000).toISOString().replace(".000Z", "Z")} · \`${x.id}\`${x.reply_count ? ` · ${x.reply_count} replies` : ""}\n${body}`;
  });
  const title = thread ? `# Thread ${thread} in ${r.startsWith("~") ? "a DM" : `#${r}`} (@${w})` : `# ${r.startsWith("~") ? "A DM" : `#${r}`} in @${w}`;
  return { uri, mimeType: "text/markdown", text: [title, "", ...lines].join("\n\n") };
}
