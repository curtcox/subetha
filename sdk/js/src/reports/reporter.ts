// Records what an app did, in memory only, and sends it to the app's owner when the person says so
// (REPORTS_PLAN.md). Nothing is stored and no request is made before `send`.
import { base64urlEncode, utf8 } from "../protocol/encoding.ts";
import { MAX_REPORT_BYTES, newReportId, REPORT_DEVICE_RE, sealingKeyId } from "../protocol/reports.ts";
import { sealTo, type SealingPublicJwk } from "../protocol/sealed.ts";
import { isPrivateName, pathOnly, REMOVED, scrub, scrubId, type ScrubRule } from "./scrub.ts";

/** What the reporter uses of a page, if there is one: it also runs in Node and in Workers. */
interface PageGlobals {
  location?: { href: string; pathname: string };
  navigator?: { userAgent?: string; language?: string; onLine?: boolean };
  screen?: { width: number; height: number };
  localStorage?: ReportStorage;
}
type ReportStorage = { getItem(name: string): string | null; setItem(name: string, value: string): void };
const here = globalThis as unknown as PageGlobals;

export interface ReporterOptions {
  /** The app's name, as its owner reads it. */
  app: string;
  version?: string;
  /** The owner's topic and public key. Without both, reporting is off and `enabled` is false. */
  topic?: string | null;
  key?: SealingPublicJwk | null;
  /** Default https://subetha.us. */
  relay?: string;
  /** More to remove: patterns, or functions giving values that are secret now. */
  remove?: ScrubRule[];
  /** What to call the current page; default its path. Never the query or fragment. */
  page?: () => string;
  /** Where the device's name for this topic is kept; default localStorage. */
  storage?: ReportStorage | null;
  fetch?: typeof fetch;
  now?: () => number;
}

type Detail = Record<string, string | number | boolean | null | undefined>;
export interface ReportStep { t: string; what: string; detail?: Record<string, string | number | boolean> }
export interface ReportError { t: string; name: string; message: string; stack?: string; request_id?: string }
export interface ReportRequest { t: string; method: string; path: string; status?: number; code?: string; request_id?: string }
export interface Report {
  v: 1;
  id: string;
  app: string;
  version: string;
  time: string;
  page?: string;
  client: Record<string, string | boolean>;
  note: string;
  steps: ReportStep[];
  errors: ReportError[];
  requests: ReportRequest[];
}
/** A finished report: `text` is what the person sees, and exactly what is sealed and sent. */
export interface BuiltReport { id: string; text: string; report: Report }
export interface SentReport { id: string; expires: number }

/** Why a report wasn't sent. `unreachable`: no answer, so offer to copy or save it. */
export class ReportSendError extends Error {
  readonly code: string;
  readonly retryAfterS: number | null;
  constructor(code: string, message: string, retryAfterS: number | null = null) {
    super(message);
    this.code = code;
    this.retryAfterS = retryAfterS;
    this.name = "ReportSendError";
  }
}

const MOST = { steps: 100, errors: 20, requests: 50 } as const;
const MAX_NOTE = 4000, MAX_TEXT = 1000, MAX_STACK = 4000;
const DEFAULT_RELAY = "https://subetha.us";

export class Reporter {
  #o: ReporterOptions;
  readonly #steps: ReportStep[] = [];
  readonly #errors: ReportError[] = [];
  readonly #requests: ReportRequest[] = [];
  #device: string | null = null;
  /** Sealing is different every time, so a retry must send what was sealed first. */
  readonly #sealed = new WeakMap<BuiltReport, Promise<{ kid: string; sealed: string }>>();

  constructor(options: ReporterOptions) {
    this.#o = options;
  }

  /** Has this copy of the app somewhere to send reports? */
  get enabled(): boolean { return !!(this.#o.topic && this.#o.key); }
  get app(): string { return this.#o.app; }
  get version(): string { return this.#o.version ?? "unknown"; }
  /** Sets options learned later, such as the topic; what was recorded before is kept. */
  configure(o: Partial<ReporterOptions>): void { this.#o = { ...this.#o, ...o }; }

  #time() { return new Date(this.#o.now?.() ?? Date.now()).toISOString(); }
  #text(s: unknown, max = MAX_TEXT): string {
    let raw: string;
    try { raw = String(s); } catch { raw = ""; }
    // Cut after removing, so that a cut can't hide half of a secret from the patterns.
    const clean = scrub(raw.slice(0, max * 8), this.#o.remove);
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  }
  #keep<T>(list: T[], item: T, most: number) {
    list.push(item);
    if (list.length > most) list.splice(0, list.length - most);
  }
  #id(id: string | null | undefined) { return id ? { request_id: scrubId(id, this.#o.remove) } : {}; }

  /** Something the app or the person did: a fixed name, and small facts. Never what the person typed. */
  step(what: string, detail?: Detail): void {
    const kept: NonNullable<ReportStep["detail"]> = {};
    for (const [k, v] of Object.entries(detail ?? {}).slice(0, 20)) {
      if (v === undefined || v === null) continue;
      kept[this.#text(k, 40)] = isPrivateName(k) ? REMOVED : typeof v === "string" ? this.#text(v, 200) : v;
    }
    this.#keep(this.#steps, { t: this.#time(), what: this.#text(what, 200), ...(Object.keys(kept).length ? { detail: kept } : {}) }, MOST.steps);
  }

  error(e: unknown, extra: { requestId?: string | null } = {}): void {
    const err = e as { name?: unknown; message?: unknown; stack?: unknown } | null;
    const message = this.#text(typeof err === "object" && err ? err.message ?? "" : e);
    const stack = typeof err?.stack === "string" ? this.#text(err.stack, MAX_STACK) : "";
    this.#keep(this.#errors, { t: this.#time(), name: this.#text(err?.name ?? "Error", 100), message, ...(stack ? { stack } : {}), ...this.#id(extra.requestId) }, MOST.errors);
  }

  /** A request and how it ended. Only the path of its address is kept; never headers or bodies. */
  request(r: { method?: string; url: string; status?: number; code?: string | null; requestId?: string | null }): void {
    this.#keep(this.#requests, {
      t: this.#time(), method: this.#text((r.method ?? "GET").toUpperCase(), 10), path: pathOnly(r.url, here.location?.href, this.#o.remove).slice(0, 300),
      ...(r.status === undefined ? {} : { status: r.status }), ...(r.code ? { code: this.#text(r.code, 80) } : {}), ...this.#id(r.requestId),
    }, MOST.requests);
  }

  #client(): Report["client"] {
    const n = here.navigator, s = here.screen;
    const out: Report["client"] = {};
    if (n?.userAgent) out.browser = n.userAgent.slice(0, 300);
    if (n?.language) out.language = n.language;
    if (s?.width) out.screen = `${s.width}x${s.height}`;
    if (typeof n?.onLine === "boolean") out.online = n.onLine;
    return out;
  }

  #page(): string | undefined {
    const p = this.#o.page?.() ?? here.location?.pathname;
    return p === undefined ? undefined : pathOnly(p, undefined, this.#o.remove);
  }

  /** The report as it would be sent, with everything recorded so far and the person's own words. */
  build(note = "", id = newReportId()): BuiltReport {
    const page = this.#page();
    const report: Report = {
      v: 1, id, app: this.#text(this.#o.app, 100), version: scrubId(this.#o.version || "unknown", this.#o.remove), time: this.#time(), ...(page ? { page } : {}),
      client: this.#client(), note: this.#text(note.trim(), MAX_NOTE), steps: [...this.#steps], errors: [...this.#errors], requests: [...this.#requests],
    };
    let text = JSON.stringify(report, null, 1);
    // Too long: drop what happened first, but keep the last error.
    while (utf8.encode(text).length > MAX_REPORT_BYTES) {
      const lists = [report.steps, report.requests, report.errors.length > 1 ? report.errors : []].filter((l) => l.length) as { t: string }[][];
      if (!lists.length) break;
      lists.reduce((a, b) => (b[0]!.t < a[0]!.t ? b : a)).shift();
      text = JSON.stringify(report, null, 1);
    }
    return { id, text, report };
  }

  /** What this device calls itself to this topic, made at the first report and used for nothing else. */
  #deviceName(topic: string): string {
    const name = `subetha-reports:${topic}`;
    let store = this.#o.storage;
    try { store ??= here.localStorage ?? null; } catch { store = null; }
    try {
      const saved = store?.getItem(name);
      if (saved && REPORT_DEVICE_RE.test(saved)) return saved;
    } catch { /* storage is blocked: use one for this page */ }
    this.#device ??= base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    try { store?.setItem(name, this.#device); } catch { /* the same */ }
    return this.#device;
  }

  /**
   * Seals and sends a built report. Call it only once the person has seen `text` and agreed. Trying
   * again with the same report can't send it twice. `credential` and `pay` are for a person who
   * chose to pay to go past the free number.
   */
  async send(built: BuiltReport, o: { credential?: string; pay?: boolean } = {}): Promise<SentReport> {
    const { topic, key } = this.#o;
    if (!topic || !key) throw new ReportSendError("off", "This copy of the app has nowhere to send reports.");
    let sealing = this.#sealed.get(built);
    if (!sealing) {
      sealing = Promise.all([sealingKeyId(key), sealTo(key, built.text)]).then(([kid, sealed]) => ({ kid, sealed }));
      this.#sealed.set(built, sealing);
    }
    const body = JSON.stringify({ topic, id: built.id, device: this.#deviceName(topic), ...(await sealing), ...(o.pay ? { pay: true } : {}) });
    let res: Response;
    try {
      res = await (this.#o.fetch ?? fetch)(`${(this.#o.relay ?? DEFAULT_RELAY).replace(/\/+$/, "")}/v1/reports`, {
        method: "POST", body, headers: { "content-type": "application/json", ...(o.credential ? { authorization: `Bearer ${o.credential}` } : {}) },
        credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20_000),
      } as RequestInit);
    } catch {
      throw new ReportSendError("unreachable", "The report couldn't be sent. Check your connection, or copy or save it instead.");
    }
    const answer = (await res.json().catch(() => ({}))) as { id?: string; expires?: number; error?: string };
    if (res.ok && answer.id && answer.expires) return { id: answer.id, expires: answer.expires };
    if (res.status === 429) {
      const s = Number(res.headers.get("retry-after")) || 3600;
      throw new ReportSendError("rate_limited", `Too many reports for now. Try again in ${wait(s)}, or copy or save this one.`, s);
    }
    throw new ReportSendError(answer.error ?? `http_${res.status}`, "The report wasn't accepted. You can copy or save it instead.");
  }
}

function wait(s: number): string {
  if (s < 90) return "a minute";
  return s < 5400 ? `${Math.ceil(s / 60)} minutes` : `${Math.ceil(s / 3600)} hours`;
}
