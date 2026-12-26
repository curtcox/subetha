// How MCP tools call the relay's REST API, and the error a refused call throws.
export type Args = Record<string, unknown>;
export type Call = (path: string, init?: RequestInit) => Promise<Response>;

export function httpError(status: number, text: string): Error & { status: number; body?: Record<string, unknown>; code?: string } {
  let parsed: Record<string, unknown> | undefined;
  try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* plain text */ }
  return Object.assign(new Error(text), { status, ...(parsed ? { body: parsed, code: typeof parsed.error === "string" ? parsed.error : undefined } : {}) });
}
