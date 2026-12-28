import { PRICES, type PriceSku } from "./price-table.ts";

type RefKind = { sku?: PriceSku; category?: "publish" | "deliveries" | "live" | "rent" | null };

// Some refs cover a variable transport, a combined charge, or a transfer. They only
// identify a SKU when the entry records one or the ref itself has enough information.
const kinds = {
  pub: { sku: "publish", category: "publish" },
  dlv: { category: "deliveries" },
  gv: { category: "deliveries" },
  lease: { sku: "deliver_live", category: "live" },
  live: { sku: "deliver_live", category: "live" },
  rent: { category: "rent" },
  rent_hold: { category: "rent" },
  devrent: { sku: "device_day", category: "rent" },
  eprent: { sku: "endpoint_day", category: "rent" },
  topup: { category: null },
  refund: { category: null },
  dispute: { category: null },
  adjust: { category: null },
  recharge: { category: null },
  invfund: { category: null },
  inmail: { sku: "inbound_email" },
  insms: { sku: "inbound_sms_us" },
  intg: { sku: "inbound_telegram" },
  verify: {},
  test: {},
  dry: { sku: "api_request" },
  dup: { sku: "api_request" },
  idem: { sku: "api_request" },
  keys: { sku: "api_request" },
  api: { sku: "api_request" },
  dl: { sku: "api_request" },
  whoami: { sku: "api_request" },
  redeliver: { sku: "api_request" },
  report: { sku: "report" },
  summary: { sku: "account_summary" },
  chat: {},
  chat_feed: {},
  names: {},
  ask: { sku: "ask" },
  up: { sku: "attachment_upload" },
  ret: { sku: "retention_message_day" },
  thumb: { sku: "chat_thumbnail" },
  xf: { sku: "transform" },
  xfs: { sku: "transform_setup" },
  xff: { sku: "transform_setup" },
  xfr: { sku: "transform_setup" },
  asme: { sku: "as_me_send" },
  asms: { sku: "transform_setup" },
  asmf: { sku: "transform_setup" },
  asmr: { sku: "transform_setup" },
  gvcs: { sku: "transform_setup" },
  gvcf: { sku: "transform_setup" },
  gvcr: { sku: "transform_setup" },
  cmdr: { sku: "transform_setup" },
  pcrs: { sku: "transform_setup" },
  pcrf: { sku: "transform_setup" },
  gvscr: { sku: "guarded_voice_screen" },
  "site-event": { sku: "site_event" },
  dba_decision: { sku: "dba_decision" },
  chat_webhook: { sku: "deliver_webhook" },
  chat_search: { sku: "chat_search_query" },
  chat_search_rent: { sku: "chat_search_mb_day" },
  chat_semantic_index: { sku: "chat_semantic_index" },
  chat_semantic_query: { sku: "chat_semantic_query" },
  topic_name: {},
  move: { sku: "record_change" },
  handle_claim: { sku: "record_change" },
} as const satisfies Record<string, RefKind>;

type RefPart = string | number | null | undefined;

export function ledgerRef(kind: keyof typeof kinds, first: RefPart, ...rest: RefPart[]): string {
  return [kind, first, ...rest].map(String).join(":");
}

function kindOf(ref: string): RefKind | undefined {
  const end = ref.indexOf(":");
  if (end < 0) return;
  // Older journals carried the rent resource type in the second segment.
  if (ref.startsWith("rent:dev:")) return kinds.devrent;
  if (ref.startsWith("rent:ep:")) return kinds.eprent;
  const key = ref.slice(0, end);
  if (Object.hasOwn(kinds, key)) return kinds[key as keyof typeof kinds];
}

export function refCategory(ref: string): RefKind["category"] {
  return kindOf(ref)?.category;
}

export function skuOf(ref: string, meta?: string | null): string | undefined {
  const sku = meta && /(?:^|[,;\s])sku=([a-z0-9_]+)(?=$|[,;\s])/i.exec(meta)?.[1]?.toLowerCase();
  return sku && Object.hasOwn(PRICES.skus, sku) ? sku : kindOf(ref)?.sku;
}
