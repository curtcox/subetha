// HTTP streams (/json, /sse, /raw) held in the Worker. A response streamed by a Durable Object keeps
// the object in memory, and billed for duration, as long as it is open (about 5,760 µ$ an hour);
// a Worker waiting on a socket is billed only for CPU. So each stream reads its topics over
// hibernating WebSockets, the same ones WebSocket subscribers use, and the Worker does the framing
// and the keepalives.
import type { Envelope } from "@subetha/sdk";

export type StreamFormat = "json" | "sse" | "raw";
export const KEEPALIVE_MS = 45_000;

const TYPES: Record<StreamFormat, string> = { sse: "text/event-stream", json: "application/x-ndjson", raw: "text/plain" };

/** One event as the stream's format writes it; null when the format leaves it out. */
export function frame(format: StreamFormat, m: Envelope): string | null {
  if (format === "sse") return `${m.event && m.event !== "message" ? `event: ${m.event}\n` : ""}${m.id ? `id: ${m.id}\n` : ""}data: ${JSON.stringify(m)}\n\n`;
  if (format === "raw") return m.event === "open" ? null : (m.event === "keepalive" ? "" : (m.message ?? "").replace(/\n/g, " ")) + "\n";
  return JSON.stringify(m) + "\n";
}

/** Streams the events of `topics` from their sockets, until the client leaves or every topic closes. */
export function streamTopics(format: StreamFormat, topics: { topic: string; socket: WebSocket }[], keepalive: (topic: string) => Envelope, everyMs = KEEPALIVE_MS): Response {
  const enc = new TextEncoder();
  const open = new Map(topics.map((t) => [t.socket, t.topic]));
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    clearInterval(timer);
    for (const socket of open.keys()) { try { socket.close(1000, "client left"); } catch { /* already closed */ } }
    open.clear();
  };
  const body = new ReadableStream<Uint8Array>({
    start(out) {
      const send = (m: Envelope) => {
        const text = frame(format, m);
        if (text === null) return;
        try { out.enqueue(enc.encode(text)); } catch { stop(); }
      };
      const gone = (socket: WebSocket) => {
        if (!open.delete(socket) || open.size) return;
        clearInterval(timer);
        try { out.close(); } catch { /* already closed */ }
      };
      for (const { socket } of topics) {
        socket.addEventListener("message", (e) => { if (typeof e.data === "string") send(JSON.parse(e.data) as Envelope); });
        socket.addEventListener("close", () => { try { socket.close(); } catch { /* already closed */ } gone(socket); });
        socket.addEventListener("error", () => gone(socket));
        socket.accept();
      }
      timer = setInterval(() => { for (const topic of open.values()) send(keepalive(topic)); }, everyMs);
    },
    cancel: stop,
  });
  return new Response(body, { headers: { "content-type": `${TYPES[format]}; charset=utf-8`, "cache-control": "no-cache", "x-accel-buffering": "no" } });
}
