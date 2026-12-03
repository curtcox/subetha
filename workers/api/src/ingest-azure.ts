// Azure Event Grid deliveries to an ingest source (device-based-auth STATUS B15 MS4, B17 VX4(b);
// todo/microsoft_integration.md §8.3). A Microsoft Graph subscription can deliver to an Event Grid
// partner topic in the customer's own Azure; an Event Grid webhook subscription then posts here.
//
// Event Grid does not sign deliveries. The source's secret travels as a delivery header
// (`x-ingest-secret`, a static delivery attribute marked secret) or as `?code=` in the endpoint
// URL. Both Event Grid schemas are accepted, as one event or a batch:
// - CloudEvents 1.0: validated first by an HTTP OPTIONS abuse-protection handshake
//   (`WebHook-Request-Origin` → `WebHook-Allowed-Origin`), answered by `allowedOrigin` here;
// - Event Grid schema: validated by a `Microsoft.EventGrid.SubscriptionValidationEvent`, answered
//   with its `validationCode` once the secret checks out.
import { timingSafeEqual } from "./crypto.ts";

export const AZURE_SECRET_HEADER = "x-ingest-secret";
/** Most events one delivery may carry; set the subscription's "max events per batch" at or below it. */
export const AZURE_MAX_EVENTS = 100;
const VALIDATION = "Microsoft.EventGrid.SubscriptionValidationEvent";

const str = (v: unknown, n = 120) => (typeof v === "string" ? v.slice(0, n) : typeof v === "number" ? String(v) : undefined);
type Obj = Record<string, unknown>;

/** Whether the delivery carries one of the source's secrets, by header or `?code=`. */
export function azureSecretMatches(url: URL, headers: Headers, secrets: string[]): boolean {
  const given = headers.get(AZURE_SECRET_HEADER) ?? url.searchParams.get("code") ?? "";
  let ok = false;
  for (const s of secrets) ok = timingSafeEqual(s, given) || ok;
  return given !== "" && ok;
}

/** The events of one delivery (a single event or a batch), or null when it is neither. */
export function azureEvents(payload: unknown): Obj[] | null {
  const list = Array.isArray(payload) ? payload : [payload];
  if (!list.length || !list.every((e) => e && typeof e === "object" && !Array.isArray(e) && typeof (e as Obj).id === "string" && (e as Obj).id !== "")) return null;
  return list as Obj[];
}

/** The validation code when the delivery is Event Grid's subscription validation, else null. */
export function azureValidationCode(events: Obj[]): string | null {
  const v = events.find((e) => e.eventType === VALIDATION || e.type === VALIDATION);
  return v ? (str((v.data as Obj | undefined)?.validationCode, 200) ?? null) : null;
}

/**
 * The thin event for one Event Grid event, in either schema. For Graph events (`Microsoft.Graph.*`)
 * it keeps the change type, resource path and subscription and tenant ids; never `clientState`,
 * `resourceData` or anything else in the payload.
 */
export function azureThin(e: Obj): { id: string; type: string; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  const put = (k: string, v: unknown) => { const s = str(v); if (s !== undefined) fields[k] = s; };
  const data = (e.data && typeof e.data === "object" ? e.data : {}) as Obj;
  put("id", e.id); put("source", e.source ?? e.topic); put("subject", e.subject); put("time", e.time ?? e.eventTime);
  put("change_type", data.changeType); put("resource", data.resource); put("subscription_id", data.subscriptionId); put("tenant_id", data.tenantId);
  return { id: str(e.id)!, type: `azure.${str(e.type ?? e.eventType, 100) ?? "event"}`, fields };
}

/** The answer to Event Grid's CloudEvents OPTIONS handshake: allow the asking origin. */
export function allowedOrigin(headers: Headers): Response | null {
  const origin = headers.get("webhook-request-origin");
  if (!origin || !/^[A-Za-z0-9.-]{1,253}$/.test(origin)) return null;
  return new Response(null, { status: 200, headers: { "webhook-allowed-origin": origin, "webhook-allowed-rate": "*", allow: "POST, OPTIONS" } });
}
