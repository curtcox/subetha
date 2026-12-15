/**
 * The runner's core (todo/interactive_docs.md §5.3, §7), shared by the CI harness
 * (scripts/run-examples.mjs) and the production runner's trusted frame: the priced fetch, HTTP
 * cells, operation matching and run accounting. Pure apart from the functions passed in, so the
 * same rules hold in CI and in the browser.
 */

/** Thrown to stop a run: a refused confirmation, a 402, a limit, a host that is not allowed. */
export class RunStopped extends Error {
  constructor(message, code, details = {}) { super(message); this.code = code; Object.assign(this, details); }
}

/**
 * Match a request against operation entries ({ id, method, path, billable }) by method and path
 * template ("/api/v1/credentials/{cid}").
 * @param {object[]} operations operation entries, each with `origin` (the site's API origin)
 * @returns {(method: string, url: string) => object | null}
 */
export function operationMatcher(operations) {
  const compiled = operations.map(op => ({ op, origin: op.origin, method: op.method.toUpperCase(), regex: new RegExp(`^${op.path.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}$`), literal: !op.path.includes('{') }));
  // Literal paths win over templates (/credentials/self before /credentials/{cid}).
  compiled.sort((a, b) => Number(b.literal) - Number(a.literal));
  return (method, url) => {
    const parsed = new URL(url);
    const found = compiled.find(entry => entry.method === method.toUpperCase() && (!entry.origin || entry.origin === parsed.origin) && entry.regex.test(parsed.pathname));
    return found ? found.op : null;
  };
}

/** `{{state.x}}`, `{{sites.dba}}` and `{{dba.thumbprint}}` substitution in an HTTP cell. */
export function substitute(template, scope) {
  return template.replace(/\{\{\s*([a-z_]+(?:\.[A-Za-z0-9_]+)+)\s*\}\}/g, (whole, path) => {
    const value = path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), scope);
    if (value === undefined) throw new RunStopped(`${whole} is not set (an earlier step sets it)`, 'unset_variable');
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

/**
 * Fill a JSON template over ctx.state: a string that is exactly one {{…}} becomes that value as
 * it is (an object stays an object), other strings are substituted, arrays and objects are walked.
 * Used for a handoff's prefilled fields and for the API call CI makes in its place (§5.2).
 * @param {unknown} template
 * @param {object} scope { state, sites, dba }
 */
export function fillTemplate(template, scope) {
  if (typeof template === 'string') {
    const whole = /^\{\{\s*([a-z_]+(?:\.[A-Za-z0-9_]+)+)\s*\}\}$/.exec(template);
    if (!whole) return substitute(template, scope);
    const value = whole[1].split('.').reduce((node, key) => (node == null ? undefined : node[key]), scope);
    if (value === undefined) throw new RunStopped(`${template} is not set (an earlier step sets it)`, 'unset_variable');
    return value;
  }
  if (Array.isArray(template)) return template.map(item => fillTemplate(item, scope));
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, fillTemplate(value, scope)]));
  return template;
}

/**
 * Parse an HTTP cell (the browser copy of node/examples.mjs parseHttpCell).
 * @param {string} source
 */
export function parseHttp(source) {
  const lines = source.replace(/\r\n/g, '\n').split('\n').filter(line => !line.trim().startsWith('#'));
  while (lines.length && !lines[0].trim()) lines.shift();
  const request = /^([A-Z]+)\s+(\S+)$/.exec((lines.shift() || '').trim());
  if (!request) throw new RunStopped('an HTTP cell starts with "METHOD URL"', 'bad_cell');
  const headers = {};
  while (lines.length && lines[0].trim()) {
    const header = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(lines.shift().trim());
    if (!header) throw new RunStopped('bad header line in an HTTP cell', 'bad_cell');
    headers[header[1]] = header[2];
  }
  const body = lines.join('\n').trim();
  return { method: request[1], url: request[2], headers, body: body || null };
}

const header = (response, name) => response.headers.get(name);
// subetha names its cost header X-Cost-Micros; the others X-Cost-Microdollars (DBA: X-DBA-Cost-Microdollars).
const costOf = response => Number(header(response, 'X-DBA-Cost-Microdollars') ?? header(response, 'X-Cost-Microdollars') ?? header(response, 'X-Cost-Micros') ?? 0) || 0;

/**
 * The priced fetch: the only network path a run has.
 * @param {object} options
 * @param {string[]} options.origins the allowed API origins (the four sites, and DBA's status origin)
 * @param {(request: Request) => Promise<Response>} options.send sends a request (the runner adds no cookies)
 * @param {(method: string, url: string, extra: { nonce?: string }) => Promise<Record<string, string>>} options.authorize the Authorization/DPoP headers for a request (signing happens here, never in edited code)
 * @param {(method: string, url: string) => object | null} options.operationFor
 * @param {(quote: object) => Promise<boolean>} options.confirm asked before each billable call the allowance does not cover
 * @param {number} [options.allowance] µ$ this run may spend on billable calls without asking
 * @param {number} [options.requestLimit] requests per run (100)
 * @param {(call: object) => void} [options.record] each finished call
 * @param {() => string} [options.idempotencyKey]
 * @returns {{ fetch: (input: string, init?: object) => Promise<Response>, totals: () => object }}
 */
export function createPricedFetch(options) {
  const { origins, send, authorize, operationFor, confirm, record = () => {}, requestLimit = 100 } = options;
  let allowance = options.allowance || 0;
  let requests = 0;
  const spent = {};
  const newKey = options.idempotencyKey || (() => crypto.randomUUID());
  const siteOf = url => new URL(url).origin;
  const nonces = new Map();
  async function call(method, url, init) {
    requests += 1;
    if (requests > requestLimit) throw new RunStopped(`This run made more than ${requestLimit} requests`, 'request_limit');
    const origin = siteOf(url);
    // A DPoP nonce challenge (RFC 9449 §8) is answered once with a fresh proof carrying the nonce.
    for (let attempt = 0; ; attempt += 1) {
      const headers = { ...(init.headers || {}), ...(await authorize(method, url, { nonce: nonces.get(origin) })) };
      const response = await send(new Request(url, { method, headers, body: init.body ?? undefined, credentials: 'omit', redirect: 'manual' }));
      const issued = response.headers.get('DPoP-Nonce');
      if (response.status !== 401 || attempt > 0) { if (issued) nonces.set(origin, issued); return response; }
      const body = await response.clone().json().catch(() => ({}));
      const nonce = issued || (typeof body.dpop_nonce === 'string' ? body.dpop_nonce : null);
      if (body.code !== 'use_dpop_nonce' || !nonce || nonce === nonces.get(origin)) return response;
      nonces.set(origin, nonce);
    }
  }
  async function pricedFetch(input, init = {}) {
    const url = new URL(String(input)).href;
    const method = (init.method || 'GET').toUpperCase();
    if (!origins.includes(siteOf(url))) throw new RunStopped(`Refused: ${siteOf(url)} is not one of the sites this runner talks to`, 'host_not_allowed', { url });
    const operation = operationFor(method, url);
    const entry = { method, url, operation: operation?.id || null, status: null, quoted: null, charged: 0 };
    try {
      if (operation?.billable) {
        const dry = new URL(url); dry.searchParams.set('dry_run', '1');
        const quoteResponse = await call(method, dry.href, init);
        const quote = await quoteResponse.json().catch(() => ({}));
        entry.quote_cost = costOf(quoteResponse);
        if (!quoteResponse.ok || quote.dry_run !== true) throw new RunStopped(`The price quote failed (${quoteResponse.status} ${quote.code || ''})`.trim(), 'quote_failed', { status: quoteResponse.status, body: quote });
        entry.quoted = quote.price_microdollars;
        const site = siteOf(url);
        const details = { operation: operation.id, price_microdollars: quote.price_microdollars, balance_microdollars: quote.balance_microdollars ?? null, sufficient: quote.sufficient ?? null, site, method, url, allowance_left: allowance };
        if (quote.price_microdollars > allowance) {
          if (!(await confirm(details))) throw new RunStopped(`Not sent: you did not confirm ${operation.id} for ${quote.price_microdollars} µ$`, 'not_confirmed', { operation: operation.id });
        } else allowance -= quote.price_microdollars;
        init = { ...init, headers: { ...(init.headers || {}), 'Idempotency-Key': init.headers?.['Idempotency-Key'] || newKey() } };
      }
      const response = await call(method, url, init);
      entry.status = response.status;
      entry.charged = costOf(response);
      const site = siteOf(url);
      spent[site] = (spent[site] || 0) + entry.charged + (entry.quote_cost || 0);
      if (response.status === 402) {
        const body = await response.clone().json().catch(() => ({}));
        throw new RunStopped(`${site} refused: not enough balance${body.deposit_url ? ` (add credit at ${body.deposit_url})` : ''}`, 'insufficient_balance', { deposit_url: body.deposit_url || null, site });
      }
      entry.response = response.clone();
      return response;
    } finally {
      record(entry);
    }
  }
  return { fetch: pricedFetch, totals: () => ({ requests, spent: { ...spent }, allowance_left: allowance }) };
}

/**
 * Run an HTTP cell through the priced fetch.
 * @param {string} source
 * @param {object} scope { state, sites, dba }
 * @param {(url: string, init: object) => Promise<Response>} fetcher
 * @returns {Promise<{ status: number, body: unknown }>}
 */
export async function runHttpCell(source, scope, fetcher) {
  const cell = parseHttp(source);
  const url = substitute(cell.url, scope);
  const headers = Object.fromEntries(Object.entries(cell.headers).map(([name, value]) => [name, substitute(value, scope)]));
  const body = cell.body === null ? undefined : substitute(cell.body, scope);
  const response = await fetcher(url, { method: cell.method, headers, body });
  const text = await response.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed };
}

/** An HTTP cell shown as `dba curl` and as a fetch call (the copyable forms). */
export function httpForms(source) {
  const cell = parseHttp(source);
  const quote = text => `'${String(text).replace(/'/g, "'\\''")}'`;
  const curl = ['dba curl', ...(cell.method === 'GET' ? [] : ['-X', cell.method]), ...Object.entries(cell.headers).flatMap(([name, value]) => ['-H', quote(`${name}: ${value}`)]), ...(cell.body ? ['--data', quote(cell.body)] : []), quote(cell.url)].join(' ');
  const init = { method: cell.method, ...(Object.keys(cell.headers).length ? { headers: cell.headers } : {}), ...(cell.body ? { body: cell.body } : {}) };
  return { curl, fetch: `await ctx.fetch(${JSON.stringify(cell.url)}, ${JSON.stringify(init)})` };
}

/**
 * The composite app manifest (spec/app-manifest.md, dba_app 1) the runner enrolls for the sibling
 * sites: the runner's origin, one grant per sibling audience with the example's actions (never
 * wildcards), $0.50 a month per site and $1 combined (D38 Q2).
 * @param {{ site_grants?: Record<string, { actions?: string[] }[]> }} example
 * @param {string} origin the runner's origin (the enrollment's requested_by)
 * @param {Record<string, string>} audiences site key → audience (hashbin → hashbin.org)
 */
export function siblingManifest(example, origin, audiences) {
  const grants = Object.entries(example.site_grants || {}).map(([site, list]) => ({
    aud: audiences[site], actions: [...new Set((list || []).flatMap(grant => grant.actions || []))].sort(), budget_usd_per_month: 0.5
  }));
  return { dba_app: 1, name: 'devicebasedauth.org docs runner', origins: [origin], purpose: 'Run the documentation examples you choose, with each billable call priced and confirmed first.', grants, budget_usd_per_month: 1 };
}

