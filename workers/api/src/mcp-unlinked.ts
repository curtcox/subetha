// Connector requests to POST /mcp that can't be served yet: the devicebasedauth.org account isn't
// linked, its balance couldn't pay for the client's last refresh, or the account turned AI-client
// access off (connector.ts). Each carries the refusal to
// show in every tool call (mcp.ts). Its own module so that
// mcp.ts stays loadable on its own (scripts/generate-tool-catalog.mjs).
import type { ApiError } from "./errors.ts";

const unlinked = new WeakMap<Request, ApiError>();

export function markUnlinked(req: Request, e: ApiError) {
  unlinked.set(req, e);
}

/** The refusal for a connector token that can't be served yet (POST /mcp only), or null. */
export function unlinkedConnector(req: Request): ApiError | null {
  return unlinked.get(req) ?? null;
}
