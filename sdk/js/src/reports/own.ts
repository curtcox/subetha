// "Report a problem" for SubEtha's own apps: the console, chat and the CLI. The relay they use names
// its operator's topic in GET /v1/config; one that names none, such as a new self-hosted relay, shows
// no button and reports to nobody.
import type { SealingPublicJwk } from "../protocol/sealed.ts";
import { Reporter } from "./reporter.ts";
import type { ScrubRule } from "./scrub.ts";

export interface RelayConfig { version?: string | null; reports?: { topic: string; key: SealingPublicJwk; days?: number } | null }

/** Handles, topics and invite codes say who talks to whom, so no report about SubEtha holds one. */
const OWN_RULES: ScrubRule[] = [/@[a-z0-9][\w-]*(?:(?:\/|%2f)[\w.%-]+)?/gi, /\binv_[\w-]+/g];

/** The parts of an API path that are the API's own words; anything else in one names a person's things. */
const WORDS = new Set("account audit apns balance bridges bridge-requests channels chat client commands config create credentials dba deliveries devices dms email endpoints export feeds finish follow health history hooks inbox integrations invites keys ledger link link-status links members message messages names note payments pins poll policy preferences presence prices publish push reactions reminders reports routing search signin start status subscriptions threads tokens topics trace unread uploads usage v1 verify whoami workspaces ws".split(" "));
export const ownPath = (path: string): string => path.split("/").map((s) => (!s || WORDS.has(s) ? s : "*")).join("/");

export const ownReporter = (app: string, version: string, page?: () => string): Reporter => new Reporter({ app, version, remove: OWN_RULES, ...(page ? { page } : {}) });

/** Points the reporter at the operator's topic. False when this relay takes no reports. */
export async function useRelay(reporter: Reporter, relay: string, f: typeof fetch): Promise<{ days?: number } | null> {
  const r = await f(`${relay}/v1/config`);
  const { version, reports } = (r.ok ? await r.json() : {}) as RelayConfig;
  if (!reports) return null;
  reporter.configure({ relay, fetch: f, topic: reports.topic, key: reports.key, ...(version ? { version: `${reporter.version}-${version}` } : {}) });
  return { ...(reports.days ? { days: reports.days } : {}) };
}

/** Records how each of this relay's requests ended: the shape of its path, its status and error code. */
export function watchFetch(reporter: Reporter, relay: string, f: typeof fetch, failed?: (path: string, status: number) => void): typeof fetch {
  return async (input, init) => {
    const address = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, relay);
    if (address.origin !== new URL(relay).origin || address.pathname === "/v1/reports") return f(input, init);
    const seen = { method: init?.method ?? (input as Request).method ?? "GET", url: ownPath(address.pathname) };
    let r: Response;
    try { r = await f(input, init); } catch (e) {
      reporter.request({ ...seen, code: (e as { name?: string } | null)?.name ?? "failed" });
      throw e;
    }
    const answer = r.ok ? null : ((await r.clone().json().catch(() => null)) as { error?: unknown; code?: unknown } | null);
    const code = [answer?.error, answer?.code].filter((c) => typeof c === "string").join("/");
    reporter.request({ ...seen, status: r.status, code: code || null, requestId: r.headers.get("cf-ray") });
    if (!r.ok) failed?.(address.pathname, r.status);
    return r;
  };
}
