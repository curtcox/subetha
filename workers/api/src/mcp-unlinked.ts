// Connector requests to POST /mcp whose devicebasedauth.org account isn't linked yet
// (connector.ts), with the refusal to show in every tool call (mcp.ts). Its own module so that
// mcp.ts stays loadable on its own (scripts/generate-tool-catalog.mjs).
import type { ApiError } from "./errors.ts";

const unlinked = new WeakMap<Request, ApiError>();

export function markUnlinked(req: Request, e: ApiError) {
  unlinked.set(req, e);
}

/** The refusal for a connector token whose DBA account is unlinked (POST /mcp only), or null. */
export function unlinkedConnector(req: Request): ApiError | null {
  return unlinked.get(req) ?? null;
}
