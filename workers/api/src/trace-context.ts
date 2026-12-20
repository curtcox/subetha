const TRACEPARENT_RE = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;

/** Extracts a valid W3C Trace Context (`traceparent` and optional `tracestate`) from headers or MCP `_meta`. */
export function parseTraceContext(src: Headers | Record<string, unknown> | undefined): { traceparent: string; tracestate?: string } | undefined {
  if (!src) return undefined;
  const get = (k: string) => (src instanceof Headers ? src.get(k) : typeof src[k] === "string" ? (src[k] as string) : null);
  const tp = get("traceparent")?.trim().toLowerCase();
  if (!tp) return undefined;
  const m = TRACEPARENT_RE.exec(tp);
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined;
  const ts = get("tracestate")?.trim();
  return { traceparent: tp, ...(ts && TRACESTATE_RE.test(ts) ? { tracestate: ts } : {}) };
}
