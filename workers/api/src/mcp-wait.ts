// How an MCP tool waits for a message on a topic.
import { httpError } from "./mcp-call.ts";

/**
 * Streams a topic's NDJSON subscription until `accept` takes a message or `timeoutMs` passes.
 * Reads bytes directly: cancelling a pipeThrough(TextDecoderStream) chain leaves a rejected
 * internal pipe promise in workerd.
 */
export async function waitOn(r: Response, timeoutMs: number, accept: (m: Record<string, any>) => boolean): Promise<Record<string, any> | null> {
  if (!r.ok) throw httpError(r.status, await r.text());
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
