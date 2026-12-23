// A topic's `reports` setting (REPORTS_PLAN.md): who sealed reports are for, and their limits.
import { checkSealingKey, isSealingKeyShape, isTopic, REPORT_DEFAULTS, type SealingPublicJwk } from "@subetha/sdk/protocol";
import { ApiError } from "./errors.ts";
import type { TopicPolicy } from "./model.ts";

export interface ReportsPolicy {
  /** Public P-256 keys reports may be sealed to: the current one first, then those older releases still use. */
  keys: SealingPublicJwk[];
  retention_days?: number;
  /** Reports from one device in an hour and in a day, before the sender must pay. */
  per_hour?: number;
  per_day?: number;
  /** Reports from one network address in a day. */
  address_per_day?: number;
  /** The most reports may cost the owner in a UTC day. */
  daily_cap_micros?: number;
}

const MAX_KEYS = 4;
const RANGES: Record<Exclude<keyof ReportsPolicy, "keys">, [number, number]> = {
  retention_days: [1, 90], per_hour: [1, 1000], per_day: [1, 1000], address_per_day: [1, 10_000], daily_cap_micros: [0, 1_000_000_000],
};

export function validReports(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const { keys, ...limits } = v as Record<string, unknown>;
  if (!Array.isArray(keys) || !keys.length || keys.length > MAX_KEYS || !keys.every(isSealingKeyShape)) return false;
  return Object.entries(limits).every(([k, n]) => {
    const range = Object.hasOwn(RANGES, k) ? RANGES[k as keyof typeof RANGES] : null;
    return !!range && Number.isInteger(n) && (n as number) >= range[0] && (n as number) <= range[1];
  });
}

/** What validReports can't see: whether the keys are real, and whether strangers could read the topic. */
export async function checkReportsPolicy(topic: string, policy: TopicPolicy): Promise<void> {
  if (!policy.reports) return;
  if (policy.public_read || topic.startsWith("t_")) throw new ApiError("bad_request", "reports need a topic only you can read: not public_read, and not a secret t_ topic");
  for (const key of policy.reports.keys) {
    await checkSealingKey(key).catch(() => { throw new ApiError("bad_request", "invalid policy field: reports (a key is not on the P-256 curve)"); });
  }
}

/** Would the two take the same reports? Defaults count as said, and the keys' order matters: the first is the current one. */
export function sameReports(a: ReportsPolicy | undefined, b: ReportsPolicy | undefined): boolean {
  if (!a || !b) return a === b;
  const whole = (r: ReportsPolicy) => {
    const { keys, ...limits } = reportSettings(r);
    return JSON.stringify([keys.map((k) => [k.x, k.y]), Object.entries(limits).sort(([x], [y]) => (x < y ? -1 : 1))]);
  };
  return whole(a) === whole(b);
}

/** Where this relay's own problems are reported (`PROBLEM_REPORTS`), or null: unset, or not usable. */
export function ownReports(json: string | undefined): { topic: string; key: SealingPublicJwk; days: number } | null {
  if (!json) return null;
  try {
    const { topic, key, days = REPORT_DEFAULTS.retention_days } = JSON.parse(json) as { topic: unknown; key: unknown; days?: unknown };
    if (typeof topic === "string" && isTopic(topic) && isSealingKeyShape(key) && Number.isInteger(days)) return { topic, key: { kty: "EC", crv: "P-256", x: key.x, y: key.y }, days: days as number };
  } catch { /* said below */ }
  console.error("PROBLEM_REPORTS must be JSON: { topic, key, days? } with a public P-256 key; nobody can report a problem");
  return null;
}

export const reportSettings = (p: ReportsPolicy): Required<ReportsPolicy> => ({ ...REPORT_DEFAULTS, ...p });
