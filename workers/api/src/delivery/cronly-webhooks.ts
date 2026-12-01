import type { Env } from "../types.ts";
import { ApiError } from "../errors.ts";

/** Cronly owns the hook URL and supplies a per-trigger secret; neither is reflected in listings. */
export function cronlyEndpointProblem(address: string, secret: unknown): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return "invalid Cronly URL"; }
  if (url.origin !== "https://cronly.org" || url.username || url.password || url.search || url.hash || url.pathname.length > 2048 || !/^\/hook\/tk_[A-Za-z0-9_.-]+$/.test(url.pathname)) return "a Cronly trigger URL is https://cronly.org/hook/tk_… without a query or fragment";
  if (typeof secret !== "string" || secret.length !== 54 || !secret.startsWith("ses_cronly_") || /[^A-Za-z0-9_-]/.test(secret)) return "secret must be the subetha_secret returned when creating a Cronly Subetha trigger";
  return null;
}

/** The local acceptance stack maps this one fixed origin, only for this explicit preset. */
export function cronlyTransportUrl(address: string, env: Env): string {
  if (env.ENVIRONMENT !== "local" || !env.LOCAL_CRONLY_ORIGIN) return address;
  let origin: URL;
  try { origin = new URL(env.LOCAL_CRONLY_ORIGIN); } catch { throw new ApiError("bad_request", "invalid local Cronly origin"); }
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || origin.origin !== env.LOCAL_CRONLY_ORIGIN || origin.origin === new URL(env.BASE_URL).origin) throw new ApiError("bad_request", "local Cronly must be a separate HTTP loopback origin");
  if (new URL(address).origin !== "https://cronly.org") throw new ApiError("bad_request", "invalid Cronly endpoint origin");
  return `${origin.origin}${new URL(address).pathname}`;
}
