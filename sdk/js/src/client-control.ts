// SubEtha client, part of the SubEtha class (client.ts). The control plane: account, billing, topic keys, topics, names, tokens, devices, endpoints, subscriptions, push and Slack.
import { unwrapTopicKey, wrapTopicKey, type DeviceKey, type SealingPublicJwk, type Transport, type WrappedKey } from "./protocol/index.ts";
import { type PushRegistration, type KeyUnwrapper, type KeyWrapper, enrollmentProof, type TopicName, SubEthaError, answerBody, topicPath } from "./client-base.ts";
import { SubEthaReceiver } from "./client-receive.ts";

export interface ReportSettings {
  topic: string;
  reports: { keys: SealingPublicJwk[]; retention_days?: number; per_hour?: number; per_day?: number; address_per_day?: number; daily_cap_micros?: number } | null;
}

/** An app's limited session: what it may do, until when (ms since the epoch), and for whom. */
export interface AppSession {
  id: string; app: string; scopes: string[]; expires_at: number;
  account: { id: string; handle: string | null; former_handle: string | null; other_handles: string[] };
}

/** The control plane: account, billing, topic keys, topics, names, tokens, devices, endpoints, subscriptions, push and Slack. */
export class SubEthaControl extends SubEthaReceiver {
  // ---- control plane ----
  /**
   * The account's handle, and what this client's own credential may do and until when (works for API
   * tokens, enrolled devices, and DBA devices). `expires_at` is ms since the epoch, null for never.
   */
  whoami() { return this.request<{ handle: string | null; credential?: { kind: "token" | "dba" | "device" | "session"; scopes?: string[]; expires_at?: number | null } }>("GET", "/v1/whoami"); }
  /** What this relay can do, as it tells anyone: asked without this client's credentials, and free. */
  async config(): Promise<{ environment?: string; devicebasedauth?: { online_decisions?: boolean }; telephony?: Record<string, boolean>; apps?: { id: string; name: string; url: string }[] }> {
    const r = await this.publicFetch(`${this.baseUrl}/v1/config`);
    if (!r.ok) throw new SubEthaError(r.status, {});
    return r.json();
  }
  handleQuote(handle: string) {
    return this.request<{ handle: string; owned: boolean; available: boolean; price_usd_micros: number }>("GET", `/v1/account/handles/${encodeURIComponent(handle)}`);
  }
  claimHandle(handle: string) {
    return this.request<{ handle: string; charged_usd_micros: number }>("PUT", `/v1/account/handles/${encodeURIComponent(handle)}`);
  }

  account() { return this.request<{ id: string; handle: string | null; former_handle?: string | null; other_handles?: string[]; email?: string | null; balance_usd_micros: number; reserved_usd_micros?: number; tier: string; topup_url?: string; dba_linked?: boolean; dba_account?: string | null; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null; oauth_daily_cap_micros?: number | null; paused?: boolean; telephony_countries?: string[]; telephony_circuit?: string | null }>("GET", "/v1/account"); }
  updateAccount(body: { handle?: string; paused?: boolean; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; oauth_daily_cap_micros?: number | null; daily_cap_usd?: number | null; monthly_cap_usd?: number | null; oauth_daily_cap_usd?: number | null; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null; telephony_countries?: string[] }) {
    const { daily_cap_usd, monthly_cap_usd, oauth_daily_cap_usd, ...rest } = body;
    const payload: Record<string, unknown> = { ...rest };
    if (daily_cap_usd !== undefined && payload.daily_cap_micros === undefined) payload.daily_cap_micros = daily_cap_usd === null ? null : Math.round(daily_cap_usd * 1e6);
    if (monthly_cap_usd !== undefined && payload.monthly_cap_micros === undefined) payload.monthly_cap_micros = monthly_cap_usd === null ? null : Math.round(monthly_cap_usd * 1e6);
    if (oauth_daily_cap_usd !== undefined && payload.oauth_daily_cap_micros === undefined) payload.oauth_daily_cap_micros = oauth_daily_cap_usd === null ? null : Math.round(oauth_daily_cap_usd * 1e6);
    return this.request<Record<string, unknown>>("PATCH", "/v1/account", payload);
  }
  balance() { return this.request<{ available_usd_micros: number; reserved_usd_micros: number }>("GET", "/v1/balance"); }
  ledger(after = 0, limit = 100) { return this.request<{ entries: unknown[] }>("GET", `/v1/ledger?after=${after}&limit=${limit}`); }
  usage(days = 30) { return this.request<Record<string, unknown>>("GET", `/v1/usage?days=${days}`); }
  audit(limit = 50, before?: number) { return this.request<{ entries: Record<string, unknown>[]; next_before?: number | null }>("GET", `/v1/audit?limit=${limit}${before ? `&before=${before}` : ""}`); }
  /** Free self-serve JSON export of the whole account (requires an admin credential). */
  exportAccount() { return this.request<Record<string, unknown>>("GET", "/v1/export"); }
  /**
   * Wraps a topic key for each device (spec §5.1) and uploads the wrapped keys (PUT /v1/keys).
   * The relay stores them but can't read them. Needs an admin token for a topic you own.
   * Pass `wrapper` where WebCrypto X25519 is missing (React Native: `coreKeyWrapper`).
   */
  async shareTopicKey(topic: string, kid: string, key: Uint8Array, deviceIds: string[], o: { wrapper?: KeyWrapper } = {}): Promise<{ stored: number }> {
    const wrap = o.wrapper ? (to: string) => o.wrapper!.wrap(key, { topic, kid, to }) : (to: string) => wrapTopicKey(key, { topic, kid, to });
    const wrapped = await Promise.all(deviceIds.map(wrap));
    let stored = 0;
    for (let i = 0; i < wrapped.length; i += 100) {
      stored += (await this.request<{ stored: number }>("PUT", "/v1/keys", { keys: wrapped.slice(i, i + 100) })).stored;
    }
    return { stored };
  }

  /**
   * Uses `key` (32 bytes, id `kid`) for a topic's E2EE from now on: publishes are encrypted with it
   * and received messages under it are decrypted. `null` forgets the topic's key.
   */
  setTopicKey(topic: string, key: { kid: string; key: Uint8Array } | null): void {
    if (!key) { delete this.topicKeys[topic]; return; }
    if (key.key.length !== 32) throw new Error("topic key must be 32 bytes");
    this.topicKeys[topic] = { kid: key.kid, key: key.key };
  }

  /** Wrapped keys: as a device, the ones addressed to it; as an admin, all of your topics' (GET /v1/keys). */
  listWrappedKeys(topic?: string) {
    return this.request<{ keys: (WrappedKey & { created_at: number })[] }>("GET", `/v1/keys${topic ? `?topic=${encodeURIComponent(topic)}` : ""}`);
  }

  /** Deletes wrapped keys for a topic, optionally only one kid and/or one device. */
  deleteWrappedKeys(topic: string, o: { kid?: string; device?: string } = {}) {
    const q = new URLSearchParams({ topic, ...(o.kid ? { kid: o.kid } : {}), ...(o.device ? { device: o.device } : {}) });
    return this.request<{ deleted: number }>("DELETE", `/v1/keys?${q}`);
  }

  /**
   * Fetches the wrapped keys addressed to this device, opens them with its device key, and uses
   * them for E2EE from then on (the newest key per topic wins). Needs `signRequests` (or a token
   * for the device's account plus `deviceKey`). Pass `unwrapper` where WebCrypto X25519 is
   * missing (React Native: `coreKeyUnwrapper` from @subetha/react-native). Returns the topics
   * whose keys were loaded.
   */
  async loadTopicKeys(o: { topic?: string; deviceKey?: DeviceKey; unwrapper?: KeyUnwrapper } = {}): Promise<Record<string, { kid: string; key: Uint8Array }>> {
    const dk = o.deviceKey ?? this.deviceKey;
    const unwrapper: KeyUnwrapper | undefined = o.unwrapper ?? (dk ? { deviceId: dk.deviceId, unwrap: (w) => unwrapTopicKey(w, dk) } : undefined);
    if (!unwrapper) throw new Error("loadTopicKeys needs a deviceKey or an unwrapper");
    const { keys } = await this.listWrappedKeys(o.topic);
    const loaded: Record<string, { kid: string; key: Uint8Array; at: number }> = {};
    for (const w of keys) {
      if (w.to !== unwrapper.deviceId) continue;
      const { created_at: at, ...wrapped } = w;
      const key = await unwrapper.unwrap(wrapped);
      if (key && (!loaded[w.topic] || at >= loaded[w.topic]!.at)) loaded[w.topic] = { kid: w.kid, key, at };
    }
    const out: Record<string, { kid: string; key: Uint8Array }> = {};
    for (const [t, { kid, key }] of Object.entries(loaded)) out[t] = this.topicKeys[t] = { kid, key };
    return out;
  }

  /** The HTML receipt for one payment (GET /v1/payments/{id}/receipt). */
  async receipt(id: string): Promise<string> {
    const r = await this.f(`${this.baseUrl}/v1/payments/${encodeURIComponent(id)}/receipt`, { headers: await this.headers() });
    const text = await r.text();
    if (!r.ok) throw new SubEthaError(r.status, answerBody(text));
    return text;
  }
  payments(limit = 50) { return this.request<{ payments: { id: string; kind: "checkout" | "auto_recharge"; amount_micros: number; fee_micros: number; credit_micros: number; refunded_micros: number; disputed: boolean; created_at: number }[] }>("GET", `/v1/payments?limit=${limit}`); }
  prices() { return this.request<Record<string, unknown>>("GET", "/v1/prices"); }
  destinationPrices() { return this.request<Record<string, unknown>>("GET", "/v1/prices/destinations"); }
  createToken(body: { name?: string; scopes: string[]; transports?: Transport[]; deny_transports?: Transport[]; daily_cap_usd?: number; total_cap_usd?: number; origins?: string[]; ips?: string[]; expires_in_s?: number; seal_to?: SealingPublicJwk }) {
    return this.request<{ id: string; token?: string; sealed_token?: string; scopes: string[]; note?: string }>("POST", "/v1/tokens", body);
  }
  listTokens() { return this.request<{ tokens: unknown[] }>("GET", "/v1/tokens"); }
  revokeToken(id: string) { return this.request("DELETE", `/v1/tokens/${encodeURIComponent(id)}`); }
  topics() { return this.request<{ topics: { name: string; policy: Record<string, unknown>; endpoint_subscriptions?: number; created_at?: number }[] }>("GET", "/v1/topics"); }
  topic(topic: string) { return this.request<Record<string, unknown>>("GET", `/v1/topics/${topicPath(topic)}`); }
  configureTopic(topic: string, policy: Record<string, unknown>) { return this.request("PUT", `/v1/topics/${topicPath(topic)}`, { policy }); }
  /** How a topic takes problem reports; `reports` is null when it takes none. */
  reportSettings(topic: string) { return this.request<ReportSettings>("GET", `/v1/reports/settings?topic=${encodeURIComponent(topic)}`); }
  /** Changes that and nothing else in the topic's policy. From a DBA device the owner approves it: `403 gate_pending` until then. */
  setReportSettings(topic: string, reports: ReportSettings["reports"]) { return this.request<ReportSettings>("PUT", "/v1/reports/settings", { topic, reports }); }
  deleteTopic(topic: string) { return this.request<{ deleted: true }>("DELETE", `/v1/topics/${topicPath(topic)}`); }
  /** What a global topic name (`doorbell`) costs, and whether it's available, taken, for sale or reserved. */
  name(name: string) { return this.request<TopicName>("GET", `/v1/names/${encodeURIComponent(name)}`); }
  /** Your global names, or with `forSale` the ones other accounts are selling. */
  names(o: { forSale?: boolean } = {}) { return this.request<{ names: TopicName[] }>("GET", `/v1/names${o.forSale ? "?for_sale=1" : ""}`); }
  /** Buys a global name for at most `maxPriceUsdMicros`. Not refundable. */
  buyName(name: string, maxPriceUsdMicros: number) { return this.request<TopicName>("POST", `/v1/names/${encodeURIComponent(name)}/buy`, { max_price_usd_micros: maxPriceUsdMicros }); }
  /** Puts your name up for sale at a price, or takes it off (`null`). A sale deletes the topic's contents. */
  sellName(name: string, askUsdMicros: number | null) { return this.request<TopicName>("PATCH", `/v1/names/${encodeURIComponent(name)}`, { ask_usd_micros: askUsdMicros }); }
  listSlackTeams() { return this.request<{ teams: { team_id: string; team_name: string; created_at: number }[] }>("GET", "/v1/slack/teams"); }
  slackInstallUrl() { return this.request<{ url: string }>("GET", "/v1/slack/install"); }
  listDevices() { return this.request<{ devices: Record<string, unknown>[] }>("GET", "/v1/devices"); }
  updateDevice(id: string, body: { name?: string; capabilities?: string[]; paused?: boolean; allow_transports?: Transport[] | null; deny_transports?: Transport[] | null }) {
    return this.request<Record<string, unknown>>("PATCH", `/v1/devices/${encodeURIComponent(id)}`, body);
  }
  revokeDevice(id: string) { return this.request<{ revoked: true }>("DELETE", `/v1/devices/${encodeURIComponent(id)}`); }
  /**
   * As a devicebasedauth.org device (the `dba` option), attach an Ed25519 signing key: topic keys
   * can then be sealed to it, and it signs requests (signRequests) and messages.
   */
  async attachDeviceKey(key: DeviceKey, o: { name?: string; capabilities?: string[] } = {}) {
    return this.request<{ id: string; enrolled: true; dba_device: string }>("POST", "/v1/devices/dba", { ...(await enrollmentProof(key)), ...o });
  }
  /** The account's link to a devicebasedauth.org account. */
  dbaLink() { return this.request<{ linked: boolean; dba_account: string | null; linked_at: number | null; issuer: string; audience: string }>("GET", "/v1/dba/link"); }
  /** Start linking to devicebasedauth.org: `"console"` (default browser redirect), `"terminal"` (server-captured callback for CLI polling), or `"device"` (one-time `link_code` for a DBA device). */
  startDbaLink(): Promise<{ url: string; expires_in: number }>;
  startDbaLink(opts: { mode?: "console" }): Promise<{ url: string; expires_in: number }>;
  startDbaLink(opts: { mode: "terminal" }): Promise<{ url: string; state: string; mode: "terminal"; expires_in: number }>;
  startDbaLink(opts: { mode: "device" }): Promise<{ link_code: string; mode: "device"; expires_in: number }>;
  startDbaLink(opts: { mode?: "console" | "terminal" | "device" } = {}) {
    return this.request<Record<string, unknown>>("POST", "/v1/dba/link/start", opts) as Promise<never>;
  }
  finishDbaLink(code: string, state: string) { return this.request<{ linked: true; dba_account: string; replaced?: string }>("POST", "/v1/dba/link/finish", { code, state }); }
  /** Poll a terminal-mode OIDC link (`startDbaLink({ mode: "terminal" })`) until the owner approves at devicebasedauth.org. */
  pollDbaLink(state: string) {
    return this.request<{ linked: true; dba_account: string; replaced?: string } | { linked: false; pending: true; retry_after: number; expires_in: number }>("POST", "/v1/dba/link/finish", { state });
  }
  /**
   * Link this device's devicebasedauth.org account from a terminal (requires a DBA device credential
   * holding `subetha:account:link` with gate approval at DBA): creates a new SubEtha account (with
   * optional `handle`), or links an existing one when given a one-time `link_code` from
   * `startDbaLink({ mode: "device" })`.
   */
  linkDbaDevice(body: { link_code?: string; handle?: string } = {}) {
    return this.request<{ linked: true; created: boolean; account_id: string; handle: string | null; dba_account: string }>("POST", "/v1/dba/link", body);
  }
  /** A one-time code for signing in to an app of this relay (the console asks for it, app-signin.ts). Needs an admin credential. */
  createAppSessionCode(app: string, challenge: string) { return this.request<{ code: string; session: string; url: string; expires_at: number }>("POST", "/v1/app-sessions/code", { app, challenge }); }
  /** Turns a one-time code into an app's own session. */
  createAppSession(code: string, verifier: string) { return this.request<AppSession & { token: string }>("POST", "/v1/app-sessions", { code, verifier }); }
  /** The app's session this client signs in with, and whose account it is. */
  appSession() { return this.request<AppSession>("GET", "/v1/app-sessions"); }
  /** Ends the session this client signs in with (an app's, or the console's) and the other of the two; any other credential is left alone. */
  endSignin() { return this.request<{ ended: boolean }>("POST", "/v1/dba/signin/end"); }
  unlinkDba() { return this.request<{ linked: false }>("DELETE", "/v1/dba/link"); }
  listEndpoints() { return this.request<{ endpoints: Record<string, unknown>[] }>("GET", "/v1/endpoints"); }
  createEndpoint(body: { kind: string; address: string; name?: string; credential_id?: string; topics?: string[]; format?: string; secret?: string; bot_token?: string; homeserver?: string; access_token?: string; qos?: number; retain?: boolean; config?: Record<string, unknown>; inbound_topic?: string | null }, opts: { idempotencyKey?: string } = {}) {
    return this.request<Record<string, unknown>>("POST", "/v1/endpoints", body, opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {});
  }
  verifyEndpoint(id: string, code: string) { return this.request<Record<string, unknown>>("POST", `/v1/endpoints/${encodeURIComponent(id)}/verify`, { code }); }
  updateEndpoint(id: string, body: { name?: string; inbound_topic?: string | null; credential_id?: string | null }) { return this.request<Record<string, unknown>>("PATCH", `/v1/endpoints/${encodeURIComponent(id)}`, body); }
  testEndpoint(id: string, body: { topic?: string; title?: string; message?: string; priority?: number; tags?: string[] } = {}) {
    return this.request<Record<string, unknown>>("POST", `/v1/endpoints/${encodeURIComponent(id)}/test`, body);
  }
  deleteEndpoint(id: string) { return this.request<{ deleted: true }>("DELETE", `/v1/endpoints/${encodeURIComponent(id)}`); }
  listSubscriptions() { return this.request<{ subscriptions: Record<string, unknown>[] }>("GET", "/v1/subscriptions"); }
  createSubscription(body: { topic: string; endpoint_id: string; after_s?: number; min_priority?: number | null; paused?: boolean; filter?: { priority?: number[]; tags?: string[]; tags_any?: string[] } }) {
    return this.request<Record<string, unknown>>("POST", "/v1/subscriptions", body);
  }
  updateSubscription(id: string, body: { filter?: { priority?: number[]; tags?: string[]; tags_any?: string[] }; after_s?: number; min_priority?: number | null; paused?: boolean }) {
    return this.request<Record<string, unknown>>("PATCH", `/v1/subscriptions/${encodeURIComponent(id)}`, body);
  }
  deleteSubscription(id: string) { return this.request<{ deleted: true }>("DELETE", `/v1/subscriptions/${encodeURIComponent(id)}`); }
  /**
   * Register this device for push and subscribe it to `topics` (1–32), in one request. `token` is
   * the APNs device token (hex), the FCM registration token, or the Web Push subscription JSON.
   * Safe to call on every launch: the same token gets its endpoint back, and only missing
   * subscriptions are added. `credentialId` picks a BYO credential (POST /v1/push/credentials).
   * Keep `endpointId` for `unregisterPush`. Works with an API token that can manage endpoints, or
   * as a devicebasedauth.org device with `subetha:notify` (the endpoint is then the device's own).
   */
  async registerPush(kind: "apns" | "fcm" | "webpush", token: string, topics: string[], opts: { credentialId?: string; name?: string } = {}): Promise<PushRegistration> {
    const endpoint = await this.createEndpoint({ kind, address: token, topics: [...new Set(topics)], ...(opts.credentialId ? { credential_id: opts.credentialId } : {}), ...(opts.name ? { name: opts.name } : {}) });
    const subs = (endpoint.subscriptions ?? []) as { topic: string; created?: boolean }[];
    return { endpointId: endpoint.id as string, endpoint, addedTopics: subs.filter((s) => s.created).map((s) => s.topic) };
  }
  /** Stop push to this device: deletes the endpoint and its subscriptions. */
  unregisterPush(endpointId: string) { return this.deleteEndpoint(endpointId); }
  listSlackBindings() { return this.request<{ bindings: Record<string, unknown>[] }>("GET", "/v1/slack/bindings"); }
  createSlackBinding(body: { team_id: string; channel: string; topic: string; inbound?: boolean; outbound?: boolean }) {
    return this.request<Record<string, unknown>>("POST", "/v1/slack/bindings", body);
  }
  deleteSlackBinding(teamId: string, channel: string) {
    return this.request<{ deleted: true }>("DELETE", `/v1/slack/bindings?team_id=${encodeURIComponent(teamId)}&channel=${encodeURIComponent(channel)}`);
  }
  listPushCredentials() { return this.request<{ credentials: Record<string, unknown>[] }>("GET", "/v1/push/credentials"); }
  createPushCredential(body: { kind: "apns" | "fcm"; name?: string; is_default?: boolean; key_p8?: string; key_id?: string; team_id?: string; topic?: string; sandbox?: boolean; service_account?: string | Record<string, unknown>; project_id?: string; client_email?: string; private_key?: string; private_key_id?: string }) {
    return this.request<Record<string, unknown>>("POST", "/v1/push/credentials", body);
  }
  deletePushCredential(id: string) { return this.request("DELETE", `/v1/push/credentials/${encodeURIComponent(id)}`); }
  trace(topic: string, id: string) { return this.request<Record<string, unknown>>("GET", `/v1/traces/${id}?topic=${encodeURIComponent(topic)}`); }
  /** Deliver a stored message to one endpoint subscription again (the replay for a dead letter). Owner only. */
  redeliver(topic: string, id: string, subscription: string) { return this.request<{ queued: true; transport: Transport; cost_micros: number }>("POST", "/v1/redeliver", { topic, id, subscription }); }
  /**
   * @deprecated Money moved to tally: the relay answers `money_moved` (410) with `topup_url`, where
   * the account's linked devicebasedauth.org identity adds money (`account().topup_url`).
   */
  checkout(amountUsd: number, o: { saveCard?: boolean; successUrl?: string; cancelUrl?: string } = {}) {
    return this.request<{ url: string }>("POST", "/v1/billing/checkout", {
      amount_usd: amountUsd,
      ...(o.saveCard ? { save_card: true } : {}),
      ...(o.successUrl ? { success_url: o.successUrl } : {}),
      ...(o.cancelUrl ? { cancel_url: o.cancelUrl } : {}),
    });
  }
}
