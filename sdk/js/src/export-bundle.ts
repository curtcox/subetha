// 256t export bundles, version 1: a manifest that lists each service's own export by the CID of its
// stored bytes, so one CID names everything a person keeps. The format and its access rules are
// Fragment Kit's spec/export-bundle.md; this is the part SubEtha writes and reads. An export is
// private, so only sealed entries are made here, and the manifest is sealed too.
import { base64urlDecode, base64urlEncode, generateSealingKey, openSealed, sealTo, utf8, type SealingPublicJwk } from "./protocol/index.ts";

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_EXPORTS = 256;
/** CIDs of content this short hold the content itself in place of its hash. */
const INLINE_BYTES = 64;
const SERVICE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

export interface ExportEntry { service: string; mediaType: string; cid: string; access: "public" | "sealed" }
export interface ExportBundle { format: "256t-export-bundle"; version: 1; exports: ExportEntry[] }
export interface ExportKey { publicJwk: SealingPublicJwk; privateJwk: JsonWebKey }

/** The 256t CID of some bytes: their length in 6 bytes, then the bytes or their SHA-512, in base64url. */
export async function contentId(text: string): Promise<string> {
  const bytes = utf8.encode(text), length = new DataView(new ArrayBuffer(8));
  length.setBigUint64(0, BigInt(bytes.length));
  const rest = bytes.length <= INLINE_BYTES ? bytes : new Uint8Array(await crypto.subtle.digest("SHA-512", bytes as BufferSource));
  return base64urlEncode(new Uint8Array(length.buffer, 2)) + base64urlEncode(rest);
}

/** Is `v` a CID, written the one way it can be, of content that isn't empty? */
export function isContentId(v: unknown): v is string {
  if (typeof v !== "string" || !/^[\w-]{9,94}$/.test(v)) return false;
  const length = base64urlDecode(v.slice(0, 8)).reduce((n, b) => n * 256 + b, 0), rest = v.slice(8);
  if (!length || rest.length !== (length <= INLINE_BYTES ? Math.ceil(length * 4 / 3) : 86)) return false;
  try { return base64urlEncode(base64urlDecode(rest)) === rest; } catch { return false; }
}

function checkFields(v: unknown, fields: string[], what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join() !== [...fields].sort().join()) throw new Error(`${what} must have exactly these fields: ${fields.join(", ")}`);
  return v as Record<string, unknown>;
}

function checkEntry(v: unknown): ExportEntry {
  const e = checkFields(v, ["service", "mediaType", "cid", "access"], "a bundle's export");
  if (typeof e.service !== "string" || !SERVICE_RE.test(e.service)) throw new Error("an export's service is a lowercase name, such as todospace");
  if (typeof e.mediaType !== "string" || !MEDIA_TYPE_RE.test(e.mediaType)) throw new Error("an export's media type is lowercase, without parameters, such as application/json");
  if (!isContentId(e.cid)) throw new Error("an export's cid must be the CID of its stored bytes");
  if (e.access !== "public" && e.access !== "sealed") throw new Error("an export's access is public or sealed");
  return e as unknown as ExportEntry;
}

/** Checks a manifest, and throws before anything in it can be used when it breaks a rule. */
export function parseExportBundle(text: string): ExportBundle {
  if (utf8.encode(text).length > MAX_MANIFEST_BYTES) throw new Error("the bundle's manifest is too large");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("the bundle's manifest is not JSON"); }
  const m = checkFields(parsed, ["format", "version", "exports"], "a bundle's manifest");
  if (m.format !== "256t-export-bundle" || m.version !== 1) throw new Error("not a version 1 export bundle");
  if (!Array.isArray(m.exports) || !m.exports.length || m.exports.length > MAX_EXPORTS) throw new Error(`a bundle lists 1 to ${MAX_EXPORTS} exports`);
  const exports = m.exports.map(checkEntry);
  if (new Set(exports.map((e) => `${e.service}:${e.cid}`)).size !== exports.length) throw new Error("the bundle lists an export twice");
  return { format: m.format, version: m.version, exports };
}

export const newExportKey = (): Promise<ExportKey> => generateSealingKey();

/** Seals one service's export to the person's own key: the bytes to store, and its entry in a manifest. */
export async function sealExport(key: ExportKey, service: string, mediaType: string, text: string): Promise<{ sealed: string; entry: ExportEntry }> {
  const sealed = await sealTo(key.publicJwk, text);
  return { sealed, entry: checkEntry({ service, mediaType, cid: await contentId(sealed), access: "sealed" }) };
}

/** Opens a sealed export or manifest. `cid`, when known, is checked before anything is decrypted. */
export async function openExport(key: ExportKey, sealed: string, cid?: string): Promise<string> {
  if (cid !== undefined && (await contentId(sealed)) !== cid) throw new Error("the file is not the one its CID names: it was changed or cut short");
  try { return await openSealed(key.privateJwk, sealed); } catch { throw new Error("the file can't be opened with this key"); }
}
