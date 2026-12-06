// Client ID Metadata Documents for the chat bridge's OAuth front door (bridge.ts). MCP 2025-11-25
// made them the way clients identify themselves, and 2026-07-28 deprecated dynamic registration:
// the client_id is an https URL whose JSON document names the client and its redirect URIs.
// The bridge fetches a document only from a host it would also redirect to (its allowlist), so an
// unauthenticated /authorize can't make it fetch arbitrary URLs.

/** Whether a client_id is a metadata-document URL (https, with a path, nothing hidden in it). */
export function isCimdClientId(id: string): boolean {
  try {
    const u = new URL(id);
    return u.protocol === "https:" && u.pathname !== "/" && !u.hash && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

export interface CimdOptions {
  fetch: typeof fetch;
  /** Hosts the bridge redirects to; a document is fetched only from one of these. */
  hosts: Set<string>;
  /** The bridge's own redirect check, applied to every redirect URI the document lists. */
  redirectOk: (uri: string) => boolean;
}

const MAX_BYTES = 5120;

/** Fetch and check a client's metadata document. Throws an Error whose message can be shown. */
export async function fetchCimd(clientId: string, o: CimdOptions): Promise<{ name: string; redirect_uris: string[] }> {
  const host = new URL(clientId).hostname;
  if (!o.hosts.has(host) || host === "localhost" || host === "127.0.0.1") throw new Error(`client metadata is accepted only from ${[...o.hosts].filter((h) => h !== "localhost" && h !== "127.0.0.1").join(", ")}`);
  const r = await o.fetch(clientId, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (r.status !== 200) throw new Error(`the client's metadata document answered ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error("the client's metadata document is too large");
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    throw new Error("the client's metadata document isn't JSON");
  }
  if (doc.client_id !== clientId) throw new Error("the client's metadata document names another client_id");
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") throw new Error("this bridge serves public clients only (token_endpoint_auth_method none)");
  const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((x): x is string => typeof x === "string") : [];
  if (!uris.length || uris.length > 10 || !uris.every(o.redirectOk)) throw new Error("the client's metadata document lists redirect URIs this bridge doesn't allow");
  const name = typeof doc.client_name === "string" ? doc.client_name.replace(/[\u0000-\u001f]/g, "").slice(0, 80) : host;
  return { name: name || host, redirect_uris: uris };
}
