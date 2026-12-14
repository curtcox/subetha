// subetha-chat-lsp over stdio, as an editor runs it: the bundled server against a fake relay.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from "vscode-jsonrpc/node";
import { completeCommandArgs, completionAt, SYSTEM_COMMANDS } from "@subetha/sdk/chat";

const ROOT = join(import.meta.dirname, "..");
const ULID = "01JD5A2Z3K8Q9V6X7W4T1R0S2N";

/** The relay's chat API, as much of it as the server reads. */
function relay(seen: string[]): Promise<Server> {
  const channels = [
    { name: "general", private: false, description: "Company-wide news", topic_line: "Be kind", member_count: 12, archived: false },
    { name: "old", private: false, description: "", topic_line: "", member_count: 1, archived: true },
  ];
  const members = [
    { handle: "alice", name: "Alice Liddell", role: "owner", kind: "human", agent: null },
    { handle: "deploybot", name: null, role: "bot", kind: "bot", agent: "deploy/1" },
  ];
  const commands = [{
    name: "deploy", description: "Deploy the app", usage: "<staging|prod> [force]", channel: null,
    args: {
      type: "object" as const,
      properties: {
        env: { type: "string" as const, enum: ["staging", "prod"], description: "Target environment" },
        force: { type: "boolean" as const, description: "Skip checks" },
      },
      required: ["env"],
    },
  }];
  const routes: Record<string, unknown> = {
    "/v1/chat/acme/channels": { channels },
    "/v1/chat/acme/members": { members },
    "/v1/chat/acme/emoji": { emoji: [{ name: "partyparrot", url: "https://cdn.test/pp.gif", type: "image/gif" }] },
    "/v1/chat/acme/commands": { commands, system: SYSTEM_COMMANDS },
  };
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const u = new URL(req.url!, "http://x");
    let body = routes[u.pathname];
    if (u.pathname === "/v1/chat/acme/complete") {
      const text = u.searchParams.get("text") ?? u.searchParams.get("q") ?? "";
      const offset = u.searchParams.get("offset") === null ? text.length : Number(u.searchParams.get("offset"));
      const at = completionAt(text, offset);
      if (at?.kind === "command_arg") {
        const items = completeCommandArgs(at, { commands, channels, members }).map(({ label, insert, detail, description, url }) => ({ label, insert, detail, description, url }));
        body = { kind: "command_arg", query: at.query, start: at.start, end: at.end, items };
      } else {
        body = text.startsWith("#") ? { kind: "channel", items: [{ label: "#general", insert: "#general", detail: "12 members", description: "Company-wide news" }] }
          : text.startsWith("/") ? { kind: "command", items: [{ label: "/deploy", insert: "/deploy ", detail: "/deploy <staging|prod> [force]" }] }
          : { kind: "mention", items: [{ label: "@alice", insert: "@alice", detail: "Alice Liddell" }] };
      }
    }
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? { error: "not_found" }));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

let server: Server, proc: ChildProcess, conn: MessageConnection;
const seen: string[] = [];
const diagnostics = new Map<string, { range: { start: { line: number; character: number } }; message: string; code: string; severity: number }[]>();

beforeAll(async () => {
  await build({ entryPoints: [join(ROOT, "src/main.ts")], outfile: join(ROOT, "dist/server.cjs"), bundle: true, platform: "node", format: "cjs", target: "node20", logLevel: "silent" });
  server = await relay(seen);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Settings from the environment, as `subetha-chat-lsp` gets them outside VS Code.
  proc = spawn(process.execPath, [join(ROOT, "bin/subetha-chat-lsp.js"), "--stdio"], { env: { ...process.env, SUBETHA_URL: url, SUBETHA_TOKEN: "se_test", SUBETHA_WORKSPACE: "acme", XDG_CONFIG_HOME: "/nonexistent" }, stdio: ["pipe", "pipe", "inherit"] });
  conn = createMessageConnection(new StreamMessageReader(proc.stdout!), new StreamMessageWriter(proc.stdin!));
  conn.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: never[] }) => { diagnostics.set(p.uri, p.diagnostics); });
  conn.onNotification("window/logMessage", () => {});
  conn.listen();
  const init = await conn.sendRequest("initialize", { processId: process.pid, rootUri: null, capabilities: {} }) as { capabilities: Record<string, unknown>; serverInfo: { name: string } };
  expect(init.serverInfo.name).toBe("subetha-chat-lsp");
  expect(init.capabilities).toMatchObject({ completionProvider: { triggerCharacters: ["@", "#", ":", "/", " ", "="] }, signatureHelpProvider: { triggerCharacters: [" "] }, hoverProvider: true, documentLinkProvider: {} });
  await conn.sendNotification("initialized", {});
}, 30_000);

afterAll(async () => {
  if (conn) { await conn.sendRequest("shutdown").catch(() => {}); await conn.sendNotification("exit").catch(() => {}); conn.dispose(); }
  proc?.kill();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

const open = (uri: string, text: string) => conn.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: "subetha-markdown", version: 1, text } });
const waitFor = async <T>(fn: () => T | undefined, ms = 5000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v !== undefined) return v; if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); }
};

describe("subetha-chat-lsp", () => {
  const uri = "file:///tmp/message.subetha.md";
  const line1 = `Hi @alice and @nobody, see #general and #nope and #old/${ULID} :tada: :partyparrot: :nonesuch: @here`;
  const text = `/dep\n${line1}\n\`@incode #incode\``;
  const col = (s: string) => line1.indexOf(s);

  it("reports unknown members, channels and emoji, and broad mentions", async () => {
    await open(uri, text);
    const d = await waitFor(() => diagnostics.get(uri));
    expect(d.map((x) => [x.code, x.range.start.line, x.range.start.character, x.severity])).toEqual([
      ["unknown-member", 1, col("@nobody"), 2], ["unknown-channel", 1, col("#nope"), 2], ["archived-channel", 1, col("#old"), 4], ["unknown-emoji", 1, col(":nonesuch:"), 3], ["broad-mention", 1, col("@here"), 3],
    ]);
    expect(d[0]!.message).toBe("@nobody isn't a member of @acme");
    expect(seen.every((s) => s.endsWith("Bearer se_test"))).toBe(true);
  });

  it("completes channels, members and commands from the relay, replacing what's typed", async () => {
    const items = await conn.sendRequest("textDocument/completion", { textDocument: { uri }, position: { line: 1, character: col("#general") + 4 } }) as { label: string; textEdit: { range: { start: { character: number }; end: { character: number } }; newText: string }; documentation?: { value: string } }[];
    expect(items[0]).toMatchObject({ label: "#general", textEdit: { newText: "#general", range: { start: { character: col("#general") }, end: { character: col("#general") + 8 } } }, documentation: { value: "Company-wide news" } });
    expect(seen.some((s) => s.startsWith("GET /v1/chat/acme/complete?q=%23gen"))).toBe(true);
    const cmd = await conn.sendRequest("textDocument/completion", { textDocument: { uri }, position: { line: 0, character: 4 } }) as { label: string; textEdit: { newText: string } }[];
    expect(cmd.map((i) => i.textEdit.newText)).toEqual(["/deploy "]);
    // Nothing completes inside code.
    expect(await conn.sendRequest("textDocument/completion", { textDocument: { uri }, position: { line: 2, character: 3 } })).toEqual([]);
  });

  it("explains on hover", async () => {
    const hover = async (line: number, character: number) => ((await conn.sendRequest("textDocument/hover", { textDocument: { uri }, position: { line, character } })) as { contents: { value: string } } | null)?.contents.value;
    expect(await hover(1, col("#general") + 2)).toMatch(/^\*\*#general\*\* · 12 members\n\n_Be kind_\n\nCompany-wide news\n\n\[Open in SubEtha\]\(http:\/\/127\.0\.0\.1:\d+\/chat\/@acme\/general\)$/);
    expect(await hover(1, col("@alice") + 1)).toBe("**@alice** · Alice Liddell\n\nowner");
    expect(await hover(1, col(":tada:") + 1)).toMatch(/^🎉 `:tada:` \(also `:party:`/);
    expect(await hover(1, col(":partyparrot:") + 1)).toBe("![:partyparrot:](https://cdn.test/pp.gif) `:partyparrot:` — custom emoji");
    expect(await hover(1, 0)).toBeUndefined();
  });

  it("links channels and messages to their permalinks", async () => {
    const links = await conn.sendRequest("textDocument/documentLink", { textDocument: { uri } }) as { target: string; range: { start: { character: number } } }[];
    expect(links.map((l) => [l.range.start.character, l.target.replace(/^http:\/\/127\.0\.0\.1:\d+/, "")])).toEqual([
      [col("#general"), "/chat/@acme/general"], [col("#nope"), "/chat/@acme/nope"], [col("#old"), `/chat/@acme/old/${ULID}`],
    ]);
  });

  it("updates diagnostics as the document changes", async () => {
    diagnostics.delete(uri);
    await conn.sendNotification("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: "All fine, @alice in #general :tada:" }] });
    expect(await waitFor(() => diagnostics.get(uri))).toEqual([]);
  });

  it("completes /command arguments, gives signature help and hovers commands", async () => {
    const cmdUri = "file:///tmp/command.subetha.md";
    await open(cmdUri, "/deploy env=st force=true");
    // Named argument value completion replaces only the value after `=`.
    const vals = await conn.sendRequest("textDocument/completion", { textDocument: { uri: cmdUri }, position: { line: 0, character: 14 } }) as { label: string; textEdit: { range: { start: { character: number }; end: { character: number } }; newText: string }; documentation?: { value: string } }[];
    expect(vals).toMatchObject([{ label: "staging", textEdit: { newText: "staging", range: { start: { character: 12 }, end: { character: 14 } } }, documentation: { value: "Target environment" } }]);
    // Signature help highlights the active parameter (`env` at col 14, `force` at col 22).
    const sigEnv = await conn.sendRequest("textDocument/signatureHelp", { textDocument: { uri: cmdUri }, position: { line: 0, character: 14 } }) as { signatures: { label: string; parameters: { label: [number, number] }[] }[]; activeParameter?: number };
    expect(sigEnv.signatures[0]!.label).toBe("/deploy <staging|prod> [force]");
    expect(sigEnv.activeParameter).toBe(0);
    const sigForce = await conn.sendRequest("textDocument/signatureHelp", { textDocument: { uri: cmdUri }, position: { line: 0, character: 22 } }) as { activeParameter?: number };
    expect(sigForce.activeParameter).toBe(1);
    // Hover on `/deploy` and on `force`.
    const hover = async (character: number) => ((await conn.sendRequest("textDocument/hover", { textDocument: { uri: cmdUri }, position: { line: 0, character } })) as { contents: { value: string } } | null)?.contents.value;
    expect(await hover(2)).toContain("**/deploy** `<staging|prod> [force]`");
    expect(await hover(17)).toBe("**force** · boolean\n\nSkip checks");
    // Positional completion skips arguments already given by name.
    await conn.sendNotification("textDocument/didChange", { textDocument: { uri: cmdUri, version: 2 }, contentChanges: [{ text: "/deploy force=true " }] });
    const pos = await conn.sendRequest("textDocument/completion", { textDocument: { uri: cmdUri }, position: { line: 0, character: 19 } }) as { label: string; textEdit: { newText: string } }[];
    expect(pos.map((i) => i.textEdit.newText)).toEqual(["staging", "prod", "env="]);
    // Built-in commands complete channels/members too.
    await conn.sendNotification("textDocument/didChange", { textDocument: { uri: cmdUri, version: 3 }, contentChanges: [{ text: "/join " }] });
    const join = await conn.sendRequest("textDocument/completion", { textDocument: { uri: cmdUri }, position: { line: 0, character: 6 } }) as { textEdit: { newText: string } }[];
    expect(join.map((i) => i.textEdit.newText)).toEqual(["#general"]);
  });
});
