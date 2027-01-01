// Files in the demo: what visitors upload, and the sample ones it draws itself. They are addressed
// as on a relay (https://subetha.us/file/…), and shown from memory as blob: URLs.
import { base64urlDecode, base64urlEncode } from "@subetha/sdk";
import { drawFile } from "../story/files.ts";
import { newId, RELAY, type DemoState } from "./state.ts";

/** Larger uploads, and any past the total, are kept only until the page is reloaded. */
const KEEP_BYTES = 300 * 1024, KEEP_TOTAL = 1500 * 1024;

const inMemory = new Map<string, Uint8Array>();
const urls = new Map<string, string>();

export const fileUrl = (id: string) => `${RELAY}/file/${id}`;
const idOf = (url: string) => /^https:\/\/subetha\.us\/file\/([a-z0-9_]+)/.exec(url)?.[1];

export function storeFile(state: DemoState, name: string, type: string, bytes: Uint8Array): { id: string; name: string; type: string; size: number; url: string } {
  const id = newId("file_");
  inMemory.set(id, bytes);
  const kept = Object.values(state.files).reduce((n, f) => n + (f.data?.length ?? 0), 0);
  const keep = bytes.length <= KEEP_BYTES && kept + bytes.length <= KEEP_TOTAL;
  state.files[id] = { name, type, size: bytes.length, ...(keep ? { data: base64urlEncode(bytes) } : {}) };
  return { id, name, type, size: bytes.length, url: fileUrl(id) };
}

/** A file's bytes, or null when it was too large to keep and the page has been reloaded since. */
export function readFile(state: DemoState, id: string): { bytes: Uint8Array; type: string } | null {
  const f = state.files[id];
  if (!f) return null;
  const bytes = inMemory.get(id) ?? (f.data !== undefined ? base64urlDecode(f.data) : f.drawn ? drawFile(f.drawn) : null);
  if (!bytes) return null;
  inMemory.set(id, bytes);
  return { bytes, type: f.type };
}

/** The address to show a relay file from: a blob: URL. Any other address is answered as it is. */
export function shownUrl(state: DemoState, url: string): string {
  const id = idOf(url);
  if (!id) return url;
  let shown = urls.get(id);
  if (!shown) {
    const f = readFile(state, id);
    if (!f) return url;
    shown = URL.createObjectURL(new Blob([f.bytes.slice().buffer as ArrayBuffer], { type: f.type }));
    urls.set(id, shown);
  }
  return shown;
}
