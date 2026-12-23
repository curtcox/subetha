// The stdio transport for SubEtha's local MCP servers (the chat bridge, problem reports).

export interface McpStdio { lines: AsyncIterable<string>; write(line: string): void | Promise<void> }

/**
 * Serves an MCP server to the local client that launched it (stdio transport): newline-delimited JSON-RPC messages in,
 * one line per response out, nothing else on `write` (diagnostics belong on stderr). Requests run
 * concurrently and are answered as they finish. Resolves when the input ends and every answer is out.
 */
export async function serveMcpStdio(server: { rpc(body: unknown): Promise<unknown> }, io: McpStdio): Promise<void> {
  const pending = new Set<Promise<void>>();
  for await (const raw of io.lines) {
    const line = raw.trim();
    if (!line) continue;
    const p = (async () => {
      let msg: unknown;
      try { msg = JSON.parse(line); } catch {
        await io.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
        return;
      }
      let out: unknown;
      try { out = await server.rpc(msg); } catch (e) {
        const id = msg && typeof msg === "object" && !Array.isArray(msg) ? ((msg as { id?: unknown }).id ?? null) : null;
        out = { jsonrpc: "2.0", id, error: { code: -32603, message: String((e as Error)?.message ?? e).slice(0, 200) } };
      }
      if (out) await io.write(JSON.stringify(out));
    })();
    pending.add(p);
    void p.finally(() => pending.delete(p));
  }
  await Promise.all(pending);
}
