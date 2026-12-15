/**
 * Runs one example the way CI does (todo/interactive_docs.md §7): every cell through the priced
 * fetch with each dry run auto-confirmed, then checks what it did against example.json and
 * builds its redacted transcript.
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createPricedFetch, runHttpCell, fillTemplate } from '../runner-core.js';
import { createRedactor, secretShaped, TRANSCRIPT_FORMAT } from '../transcript.js';

/** Operations that create something an example must declare in `creates`. */
export const CREATING = {
  'dba:op/post_api_v1_credentials': 'dba:credential', 'dba:op/post_api_v1_enrollments': 'dba:credential',
  'dba:op/post_api_v1_links': 'dba:provider_link', 'dba:op/post_api_v1_address_lists': 'dba:address_list',
  'dba:op/post_api_v1_keys': 'dba:api_key', 'dba:op/post_api_v1_enrollment_tokens': 'dba:enrollment_token'
};

/** The state key an HTTP cell's response is saved under: "01-whoami.http" → "whoami". */
export const stateKey = name => name.replace(/-([a-z0-9])/g, (_, char) => char.toUpperCase());

/**
 * Run an example.
 * @param {object} example from loadExample()
 * @param {object} options
 * @param {string} options.dir the example's directory (for importing JS steps)
 * @param {Record<string, string>} options.sites site key → local origin
 * @param {Record<string, string>} options.shownSites site key → production origin (what transcripts show)
 * @param {string[]} options.origins allowed origins
 * @param {(request: Request) => Promise<Response>} options.send
 * @param {(method: string, url: string) => Promise<object>} options.authorize
 * @param {(method: string, url: string) => object | null} options.operationFor
 * @param {object} options.dba the runner device as ctx.dba sees it
 * @param {Record<string, string>} [options.literals] other strings to redact
 * @param {Record<string, string>} [options.creating] operation id → the kind of thing it creates, which
 *   the example must list in `creates` (default: DBA's)
 * @param {(call: { method: string, path: string, body: unknown }) => Promise<{ status: number }>} [options.completeHandoff]
 *   makes a handoff's API call as the owner, where the reader would submit the dashboard form
 * @returns {Promise<{ transcript: object, problems: string[], observed: string[], spent: number }>}
 */
export async function runExample(example, options) {
  const origins = Object.fromEntries(Object.entries(options.sites).map(([key, origin]) => [origin, options.shownSites[key]]));
  const redactor = createRedactor(origins, options.literals);
  const problems = []; const calls = []; const output = []; const pending = [];
  let step = null;
  const priced = createPricedFetch({
    origins: options.origins, send: options.send, authorize: options.authorize, operationFor: options.operationFor,
    allowance: 0, confirm: async () => true, idempotencyKey: () => `docs-example-${example.slug}-${calls.length + 1}`,
    record: entry => {
      const call = { step, method: entry.method, url: redactor.text(entry.url), operation: entry.operation, status: entry.status, quoted: entry.quoted, charged: entry.charged, quote_cost: entry.quote_cost || 0 };
      calls.push(call);
      if (entry.response) pending.push(entry.response.text().then(text => { let body = text; try { body = JSON.parse(text); } catch { /* text */ } call.response = { status: entry.status, body: redactor.value(body) }; }));
      else call.response = { status: entry.status, body: null };
    }
  });
  const state = {};
  const ctx = {
    fetch: priced.fetch, sites: { ...options.sites }, dba: Object.freeze({ ...options.dba }), state,
    log: (...values) => output.push(redactor.text(values.map(value => (typeof value === 'string' ? value : JSON.stringify(value))).join(' '))),
    show: (kind, data) => output.push(`[${kind}] ${redactor.text(JSON.stringify(data))}`)
  };
  let failed = null;
  const handoffs = [];
  for (const [index, cell] of example.steps.entries()) {
    step = cell.file;
    try {
      if (cell.language === 'http') {
        const result = await runHttpCell(cell.source, { state, sites: ctx.sites, dba: ctx.dba }, priced.fetch);
        state[stateKey(cell.name)] = result.body;
        output.push(`${cell.file}: ${result.status}`);
      } else {
        const module = await import(`${pathToFileURL(join(options.dir, 'steps', cell.file)).href}?run=${Date.now()}`);
        await module.run(ctx);
      }
      for (const handoff of (example.meta.handoffs || []).filter(item => item.after === index)) {
        if (!options.completeHandoff) throw new Error(`the handoff "${handoff.title}" needs an owner to complete it`);
        const scope = { state, sites: ctx.sites, dba: ctx.dba };
        const call = { method: handoff.api.method, path: fillTemplate(handoff.api.path, scope), body: fillTemplate(handoff.api.body ?? null, scope) };
        fillTemplate(handoff.fields, scope); // every prefilled field must resolve, as in the runner
        const result = await options.completeHandoff(call);
        if (result.status >= 300) throw new Error(`the handoff "${handoff.title}" (${call.method} ${call.path}) answered ${result.status}`);
        handoffs.push({ after: index, title: handoff.title, method: call.method, path: redactor.text(call.path), status: result.status });
      }
    } catch (error) {
      failed = `${cell.file}: ${error.message}`;
      break;
    }
  }
  await Promise.all(pending);
  if (failed) problems.push(`${example.slug} failed at ${failed}`);
  // What it did, against what it says it does.
  const observed = [...new Set(calls.map(call => call.operation).filter(Boolean))].sort();
  const declared = example.meta.uses.filter(id => /:op\//.test(id)).sort();
  if (JSON.stringify(observed) !== JSON.stringify(declared)) problems.push(`${example.slug}: uses lists operations ${declared.join(', ') || '(none)'} but the run called ${observed.join(', ') || '(none)'}`);
  for (const call of calls) if (!call.operation) problems.push(`${example.slug}: ${call.method} ${call.url} matches no documented operation`);
  const spent = calls.reduce((sum, call) => sum + (call.charged || 0) + (call.quote_cost || 0), 0);
  if (spent > example.meta.cost) problems.push(`${example.slug}: spent ${spent} µ$, more than its cost bound ${example.meta.cost}`);
  for (const call of calls) if (call.quoted !== null && call.quoted !== undefined && call.status < 400 && call.quoted !== call.charged) problems.push(`${example.slug}: ${call.operation} was quoted ${call.quoted} µ$ but charged ${call.charged}`);
  for (const call of calls) {
    const kind = (options.creating || CREATING)[call.operation];
    if (kind && call.status < 300 && !example.meta.creates.includes(kind)) problems.push(`${example.slug}: it creates ${kind} (${call.operation}) but creates does not list it`);
  }
  const transcript = {
    format: TRANSCRIPT_FORMAT, example: example.meta.id, recorded_on: 'local stack', dba: redactor.value({ thumbprint: options.dba.thumbprint, credential: options.dba.credential, payload: options.dba.payload }),
    calls: calls.map(({ quote_cost, ...call }) => ({ ...call, ...(quote_cost ? { quote_cost } : {}) })), ...(handoffs.length ? { handoffs } : {}), output, spent_microdollars: spent
  };
  const leaked = secretShaped(JSON.stringify(transcript));
  if (leaked) problems.push(`${example.slug}: the transcript still holds something secret-shaped: ${leaked.slice(0, 40)}`);
  return { transcript, problems, observed, spent };
}
