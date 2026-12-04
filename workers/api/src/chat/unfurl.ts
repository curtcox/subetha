// Link previews for chat (CHAT_PLAN §3.4, mechanism `link_unfurl`): the relay fetches a linked
// page and reads its title, description, site name and image from Open Graph, Twitter card or
// HTML tags. Server-side fetches of arbitrary URLs are guarded: http(s) on standard ports only,
// no IP literals in private, loopback or link-local ranges, no internal host names, every
// redirect re-checked, 5 s and 512 KB limits, HTML only.

export interface Preview { url: string; title?: string; description?: string; site_name?: string; image?: string }

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 5000;

function privateV4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** Why a URL may not be fetched for a preview, or null if it may. */
export function unfurlRefusal(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return "not a URL"; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only http and https links get previews";
  if (u.username || u.password) return "links with credentials don't get previews";
  if (u.port && u.port !== "80" && u.port !== "443") return "only standard ports";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") && !host.startsWith("[")) return "internal host names don't get previews";
  if (host === "localhost" || /\.(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(host)) return "internal host names don't get previews";
  if (privateV4(host)) return "private addresses don't get previews";
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1);
    if (v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^::ffff:/.test(v6)) return "private addresses don't get previews";
  }
  if (/^\d+$/.test(host) || /^0x/i.test(host)) return "numeric hosts don't get previews";
  return null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
  if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
const clean = (s: string | undefined, max: number) => {
  if (!s) return undefined;
  const t = decode(s).replace(/\s+/g, " ").trim();
  return t ? ([...t].length > max ? [...t].slice(0, max - 1).join("") + "…" : t) : undefined;
};

/** The preview fields of an HTML page. */
export function parsePreview(html: string, url: string): Preview {
  const head = html.slice(0, MAX_BYTES);
  const meta = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attr = (n: string) => new RegExp(`\\b${n}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
    const key = attr("property") ?? attr("name");
    const content = attr("content");
    if (!key || !content) continue;
    const k = (key[2] ?? key[3] ?? key[4] ?? "").toLowerCase();
    if (!meta.has(k)) meta.set(k, content[2] ?? content[3] ?? content[4] ?? "");
  }
  const title = meta.get("og:title") ?? meta.get("twitter:title") ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const description = meta.get("og:description") ?? meta.get("twitter:description") ?? meta.get("description");
  let image = meta.get("og:image") ?? meta.get("twitter:image");
  if (image) {
    try { image = new URL(decode(image), url).toString(); } catch { image = undefined; }
    if (image && !/^https?:/.test(image)) image = undefined;
  }
  const p: Preview = { url };
  const t = clean(title, 200), d = clean(description, 400), s = clean(meta.get("og:site_name"), 100);
  if (t) p.title = t;
  if (d) p.description = d;
  if (s) p.site_name = s;
  if (image) p.image = image;
  return p;
}

/** Fetches a page's preview, or throws a short reason. */
export async function fetchPreview(raw: string, fetcher: typeof fetch = fetch): Promise<Preview> {
  let url = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const refused = unfurlRefusal(url);
    if (refused) throw new Error(refused);
    const r = await fetcher(url, {
      redirect: "manual",
      headers: { accept: "text/html,application/xhtml+xml;q=0.9", "user-agent": "SubEthaBot/1.0 (link previews; +https://subetha.us/docs/chat.html)" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.body?.cancel();
      url = new URL(r.headers.get("location")!, url).toString();
      continue;
    }
    if (!r.ok) { await r.body?.cancel(); throw new Error(`the page answered ${r.status}`); }
    if (!/text\/html|application\/xhtml/i.test(r.headers.get("content-type") ?? "")) { await r.body?.cancel(); throw new Error("not an HTML page"); }
    return parsePreview(await readLimited(r, MAX_BYTES), url);
  }
  throw new Error("too many redirects");
}

async function readLimited(r: Response, max: number): Promise<string> {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.length;
    if (n >= max) { await reader.cancel(); break; }
  }
  const all = new Uint8Array(Math.min(n, max));
  let off = 0;
  for (const c of chunks) { const take = Math.min(c.length, all.length - off); all.set(c.subarray(0, take), off); off += take; if (off >= all.length) break; }
  return new TextDecoder().decode(all);
}
