// `subetha chat` commands: workspaces, invites, joining, members, channels and DMs.
import { parseInviteLink } from "./chat/client.ts";
import { parseRoom, durationS, usd, type ChatCli } from "./chat-cli-shared.ts";

/** Runs `sub` if it is one of these commands; undefined if it isn't. */
export async function workspaceCommands(sub: string | undefined, x: ChatCli): Promise<number | undefined> {
  const { chat, pos, flags, io, str, json, contentType, accept, need, e2ee } = x;
  switch (sub) {
    case "workspaces": {
      const { workspaces } = await chat.workspaces();
      if (flags.json) json(workspaces);
      else for (const w of workspaces) io.out(`@${w.workspace}  as @${w.handle} (${w.role})`);
      return 0;
    }
    case "create": {
      const [workspace] = pos;
      const r = await chat.createWorkspace({
        ...(workspace ? { workspace } : {}),
        ...(str("name") ? { name: str("name") } : {}),
        ...(str("description") ? { description: str("description") } : {}),
      });
      io.out(flags.json ? JSON.stringify(r) : `created workspace @${r.workspace.workspace} with #${r.general.name}`);
      return 0;
    }
    case "invite": {
      if (pos[0] === "revoke") {
        pos.shift();
        const ws = need(pos.shift(), "invite revoke WS ID"), id = need(pos.shift(), "invite revoke WS ID");
        const r = await chat.revokeInvite(ws, id);
        io.out(flags.json ? JSON.stringify(r) : `revoked ${id}${r.refunded_usd_micros ? `; ${usd(r.refunded_usd_micros)} of unclaimed credit returned` : ""}`);
        return 0;
      }
      const ws = need(pos.shift(), "invite WS");
      const expires = str("expires") ? durationS(str("expires")!) : undefined;
      const inv = await chat.invite(ws, {
        ...(str("role") ? { role: str("role") as "member" } : {}), ...(str("kind") ? { kind: str("kind") } : {}), ...(str("max-uses") ? { max_uses: Number(str("max-uses")) } : {}),
        ...(expires ? { expires_in_s: expires } : {}), ...(str("credit") ? { credit_usd: Number(str("credit")) } : {}),
      });
      io.out(flags.json ? JSON.stringify(inv) : inv.url ?? inv.code);
      return 0;
    }
    case "invites": {
      const ws = need(pos.shift(), "invites WS");
      const { invites } = await chat.invites(ws);
      if (flags.json) json(invites);
      else for (const i of invites) io.out(`${i.id}  ${i.state ?? (i.revoked ? "revoked" : "open")}  ${i.role}/${i.kind}  ${i.uses}${i.max_uses === null ? "" : `/${i.max_uses}`} used${i.credit_usd_micros ? `  ${usd(i.credit_usd_micros)} each` : ""}${i.expires ? `  expires ${new Date(i.expires * 1000).toISOString().slice(0, 16)}Z` : ""}`);
      return 0;
    }
    case "join": {
      const first = need(pos.shift(), "join LINK | join WS CODE");
      const link = parseInviteLink(first);
      const o = { ...(str("handle") ? { handle: str("handle") } : {}), ...(str("name") ? { name: str("name") } : {}), ...(str("agent") ? { agent: str("agent") } : {}), ...(accept() ? { accept: accept() } : {}) };
      if (link) {
        const r = await chat.joinWithLink(link.workspace, link.code, o);
        if (flags.json) { io.out(JSON.stringify(r)); return 0; }
        io.out(`joined @${link.workspace} as @${r.member.handle} (${r.member.role})${r.credit_usd_micros ? `, with ${usd(r.credit_usd_micros)} of credit` : ""}`);
        if (r.token) io.out(`created account @${r.account!.handle}; its token (shown once): ${r.token}\nsave it with: subetha login ${r.token}`);
        return 0;
      }
      const code = need(pos.shift(), "join WS CODE");
      const m = await chat.join(first, code, o);
      io.out(flags.json ? JSON.stringify(m) : `joined @${first.replace(/^@/, "")} as @${m.handle} (${m.role})`);
      return 0;
    }
    case "members": {
      const { members } = await chat.members(need(pos.shift(), "members WS"));
      if (flags.json) json(members);
      else for (const m of members) io.out(`@${m.handle}${m.name ? ` (${m.name})` : ""}  ${m.role}${m.kind !== "human" ? ` ${m.kind}` : ""}${m.agent ? `  ${m.agent}` : ""}${m.invited_by ? `  ${m.kind === "agent" ? "brought" : "invited"} by @${m.invited_by}` : ""}`);
      return 0;
    }
    case "channels": {
      const { channels } = await chat.channels(need(pos.shift(), "channels WS"));
      if (flags.json) json(channels);
      else for (const c of channels) io.out(`#${c.name}${c.encrypted ? " (encrypted)" : c.private ? " (private)" : ""}${c.archived ? " (archived)" : ""}  ${c.member_count} members${c.topic_line ? `  — ${c.topic_line}` : ""}`);
      return 0;
    }
    case "channel": {
      const action = pos.shift();
      if (action === "create") {
        const ws = need(pos.shift(), "channel create WS NAME"), name = need(pos.shift(), "channel create WS NAME");
        const c = await chat.createChannel(ws, { name, private: !!flags.private || !!flags.encrypted, ...(flags.encrypted ? { encrypted: true } : {}), ...(str("description") ? { description: str("description") } : {}), ...(str("topic-line") ? { topic_line: str("topic-line") } : {}) });
        if (c.encrypted) await (await e2ee(ws)).ready({ channel: c.name });
        io.out(flags.json ? JSON.stringify(c) : `created #${c.name} (${c.topic})${c.encrypted ? ", end-to-end encrypted" : ""}`);
        return 0;
      }
      const { ws, room } = parseRoom(pos.shift());
      if (!("channel" in room)) throw new Error("channel commands take a channel, not a DM");
      if (action === "join") { await chat.addToChannel(ws, room.channel, undefined, accept() ? { accept: accept() } : {}); io.out(`joined #${room.channel}`); return 0; }
      if (action === "leave") { const me = await chat.workspace(ws); await chat.removeFromChannel(ws, room.channel, me.you.handle); io.out(`left #${room.channel}`); return 0; }
      if (action === "add") { const h = need(pos.shift(), "channel add ROOM HANDLE"); await chat.addToChannel(ws, room.channel, h.replace(/^@/, "")); io.out(`added @${h.replace(/^@/, "")} to #${room.channel}`); return 0; }
      if (action === "archive") { await chat.updateChannel(ws, room.channel, { archived: !flags.undo }); io.out(`${flags.undo ? "unarchived" : "archived"} #${room.channel}`); return 0; }
      throw new Error("usage: subetha chat channel create|join|leave|add|archive …");
    }
    case "dm": {
      const ws = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]");
      const handles = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]").split(",").map((h) => h.trim().replace(/^@/, "")).filter(Boolean);
      const dm = await chat.openDm(ws, handles, flags.encrypted ? { encrypted: true } : {});
      if (pos.length) {
        const m = dm.encrypted ? await (await e2ee(ws)).post({ dm: dm.id }, pos.join(" ")) : await chat.post(ws, { dm: dm.id }, pos.join(" "), { contentType });
        io.out(flags.json ? JSON.stringify(m) : `posted ${m.id} to ${ws.replace(/^@/, "")}/dm:${dm.id}`);
      } else io.out(flags.json ? JSON.stringify(dm) : `${ws.replace(/^@/, "")}/dm:${dm.id}  (${dm.members.map((h) => `@${h}`).join(", ")})`);
      return 0;
    }
  }
  return undefined;
}
