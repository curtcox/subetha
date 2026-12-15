/**
 * Runnable examples (todo/interactive_docs.md §4): docs/examples/<slug>/ with example.json,
 * steps/NN-<name>.js|.http, optional cleanup.js and readonly/ files, and transcript.json written
 * by the CI harness. Each becomes an `example` entry, a page, and a JSON bundle the runner loads.
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeId, parseId } from '../ids.js';
import { escapeHtml, safeHref } from '../escape.js';
import { relatedHtml } from './pages.mjs';

const REQUIRED = ['title', 'summary', 'sites', 'uses', 'cost', 'creates', 'languages', 'status'];
const REQUIRE = /^(account|balance):(dba|hashbin|cronly|subetha)$|^(provider_link|vendor_account):[a-z0-9-]+$|^(gate|device):[a-z0-9_-]+$/;
const STEP = /^(\d{2})-([a-z0-9-]+)\.(js|http)$/;

/** The `// why:` (JS) or `# why:` (HTTP) lines of a step: shown beside the cell. */
export function stepWhy(source, language) {
  const prefix = language === 'http' ? /^#\s*why:\s?(.*)$/ : /^\/\/\s*why:\s?(.*)$/;
  return source.split('\n').map(line => prefix.exec(line.trim())?.[1]).filter(Boolean).join(' ');
}

/**
 * Parse an HTTP cell: request line, headers, blank line, body. `#` lines are comments.
 * @param {string} source
 * @returns {{ method: string, url: string, headers: Record<string, string>, body: string | null }}
 */
export function parseHttpCell(source) {
  const lines = source.replace(/\r\n/g, '\n').split('\n').filter(line => !line.trim().startsWith('#'));
  while (lines.length && !lines[0].trim()) lines.shift();
  const request = /^([A-Z]+)\s+(\S+)$/.exec((lines.shift() || '').trim());
  if (!request) throw new Error('an HTTP cell starts with "METHOD URL"');
  const headers = {};
  while (lines.length && lines[0].trim()) {
    const header = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(lines.shift().trim());
    if (!header) throw new Error('bad header line in an HTTP cell');
    headers[header[1]] = header[2];
  }
  const body = lines.join('\n').trim();
  return { method: request[1], url: request[2], headers, body: body || null };
}

const FIELD_VALUE = value => typeof value === 'string' || typeof value === 'boolean' || (Array.isArray(value) && value.every(item => typeof item === 'string'));

/**
 * Check an example's dashboard handoffs (§5.2): after which step, the dashboard page and form the
 * reader completes, the fields it is prefilled with (templates over ctx.state, never secrets), and
 * the API call the form makes, which CI makes as the local owner.
 * @returns {string[]} problems
 */
export function handoffProblems(slug, handoffs, stepCount) {
  if (handoffs === undefined) return [];
  if (!Array.isArray(handoffs)) return [`${slug}: handoffs is an array`];
  const problems = [];
  handoffs.forEach((handoff, index) => {
    const at = `${slug}: handoffs[${index}]`;
    if (!Number.isInteger(handoff?.after) || handoff.after < 0 || handoff.after >= stepCount - 1) problems.push(`${at}.after is the index of a step that has a later step to read the result back`);
    if (typeof handoff?.title !== 'string' || !handoff.title) problems.push(`${at}.title is required`);
    if (typeof handoff?.page !== 'string' || !/^\/[a-z0-9-]+\.html#[a-z-]+$/.test(handoff.page)) problems.push(`${at}.page is a dashboard page such as /app.html#gates`);
    if (typeof handoff?.form !== 'string' || !/^[a-z0-9-]+$/.test(handoff.form)) problems.push(`${at}.form is the id of the form on that page`);
    if (!handoff?.fields || typeof handoff.fields !== 'object' || !Object.values(handoff.fields).every(FIELD_VALUE)) problems.push(`${at}.fields maps field names to strings, booleans or lists of strings`);
    const api = handoff?.api;
    if (!api || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(api.method) || typeof api.path !== 'string' || !api.path.startsWith('/api/')) problems.push(`${at}.api is the call the form makes: { method, path, body }`);
  });
  return problems;
}

/**
 * Load one example directory.
 * @param {string} dir absolute path of docs/examples/<slug>
 * @param {string} site the publishing site
 * @returns {object} { meta, steps: [{ name, language, source, why }], cleanup, readonly: [...], transcript }
 */
export function loadExample(dir, site) {
  const slug = dir.split('/').pop();
  const meta = JSON.parse(readFileSync(join(dir, 'example.json'), 'utf8'));
  const problems = [];
  for (const field of REQUIRED) if (meta[field] === undefined) problems.push(`${slug}: example.json needs ${field}`);
  const parsed = parseId(meta.id);
  if (!parsed || parsed.kind !== 'example' || parsed.slug !== slug || (parsed.site !== site && parsed.site !== 'x')) problems.push(`${slug}: id must be ${site}:example/${slug}${site === 'dba' ? ` or x:example/${slug}` : ''}`);
  for (const requirement of meta.requires || []) if (!REQUIRE.test(requirement)) problems.push(`${slug}: unknown requirement ${requirement}`);
  if (!Number.isInteger(meta.cost) || meta.cost < 0) problems.push(`${slug}: cost is an integer number of µ$`);
  const stepsDir = join(dir, 'steps');
  const names = existsSync(stepsDir) ? readdirSync(stepsDir).sort() : [];
  const steps = names.map(name => {
    const match = STEP.exec(name);
    if (!match) { problems.push(`${slug}: step ${name} must be NN-<name>.js or .http`); return null; }
    const source = readFileSync(join(stepsDir, name), 'utf8');
    const language = match[3] === 'js' ? 'javascript' : 'http';
    if (language === 'http') { try { parseHttpCell(source); } catch (error) { problems.push(`${slug}/${name}: ${error.message}`); } }
    else if (!/export\s+async\s+function\s+run\s*\(\s*ctx\s*\)/.test(source)) problems.push(`${slug}/${name}: a JS step exports async function run(ctx)`);
    return { name: match[2], file: name, language, source, why: stepWhy(source, language) };
  }).filter(Boolean);
  if (!steps.length) problems.push(`${slug}: no steps`);
  problems.push(...handoffProblems(slug, meta.handoffs, steps.length));
  const cleanup = existsSync(join(dir, 'cleanup.js')) ? readFileSync(join(dir, 'cleanup.js'), 'utf8') : null;
  const readonlyDir = join(dir, 'readonly');
  const readonly = (meta.readonly || []).map(item => ({ ...item }));
  if (existsSync(readonlyDir)) for (const name of readdirSync(readonlyDir).sort()) if (statSync(join(readonlyDir, name)).isFile()) readonly.push({ file: `docs/examples/${slug}/readonly/${name}`, language: name.split('.').pop(), source: readFileSync(join(readonlyDir, name), 'utf8') });
  const transcriptPath = join(dir, 'transcript.json');
  const transcript = existsSync(transcriptPath) ? JSON.parse(readFileSync(transcriptPath, 'utf8')) : null;
  if (problems.length) throw new Error(problems.join('\n'));
  return { slug, meta, steps, cleanup, readonly, transcript };
}

/** Every example directory under dir. */
export function exampleDirs(dir) {
  return existsSync(dir) ? readdirSync(dir).filter(name => existsSync(join(dir, name, 'example.json'))).sort().map(name => join(dir, name)) : [];
}

/**
 * Example entries for a site's build.
 * @param {string} dir absolute path of docs/examples
 * @param {object} config the site's docs config
 * @returns {object[]}
 */
export function exampleEntries(dir, config) {
  return exampleDirs(dir).map(exampleDir => {
    const example = loadExample(exampleDir, config.site);
    const { meta } = example;
    const parsed = parseId(meta.id);
    const runnable = example.steps.length > 0;
    return {
      id: meta.id || makeId(config.site, 'example', example.slug), kind: 'example', site: parsed.site, title: meta.title, summary: meta.summary,
      url: `/docs/examples/${example.slug}.html`, status: meta.status,
      links: { uses: [...meta.uses], ...(meta.requires_entries?.length ? { requires: meta.requires_entries } : {}) },
      facets: { vendors: meta.vendors || [], languages: meta.languages, runnable },
      _render: { example }
    };
  });
}

/** The JSON bundle the runner loads for an example: steps, cleanup, metadata and transcript. */
export function exampleBundle(entry) {
  const { example } = entry._render;
  return {
    format: 'dba-docs-example/1', id: entry.id, title: entry.title, summary: entry.summary, status: entry.status,
    sites: example.meta.sites, uses: example.meta.uses, grants: example.meta.grants || [], site_grants: example.meta.site_grants || {}, requires: example.meta.requires || [], cost: example.meta.cost,
    creates: example.meta.creates, handoffs: example.meta.handoffs || [], cleanup_note: example.meta.cleanup_note || null,
    steps: example.steps.map(({ name, file, language, source, why }) => ({ name, file, language, source, why })),
    cleanup: example.cleanup, transcript: example.transcript
  };
}

const REQUIREMENT_TEXT = {
  account: site => `A ${site} account${site === 'dba' ? '' : ' linked to devicebasedauth.org'}`,
  balance: site => `Credit on ${site} (at least this example's cost)`,
  provider_link: vendor => `A ${vendor} provider link`, vendor_account: vendor => `An account at ${vendor}`,
  gate: kind => `A ${kind} gate`, device: kind => `A ${kind} device`
};

/**
 * An example page body: what it needs, what it costs and leaves behind, the cells (readable without
 * JavaScript), what CI saw, read-only versions and the runner mount point.
 */
export function examplePage(entry, context) {
  const { example } = entry._render;
  const { meta } = example;
  const parts = [`<h1>${escapeHtml(entry.title)}</h1>`, `<p class="lead">${escapeHtml(entry.summary)}</p>`];
  if (entry.status === 'not_live') parts.push('<p class="notice">This feature has not passed its live check on production yet; the transcript is from CI.</p>');
  const facts = [`<dt>Sites</dt><dd>${meta.sites.map(escapeHtml).join(', ')}</dd>`, `<dt>Costs at most</dt><dd>${meta.cost} µ$ ($${(meta.cost / 1e6).toFixed(6)}), each billable call priced and confirmed first</dd>`];
  if (meta.requires?.length) facts.push(`<dt>You need</dt><dd><ul>${meta.requires.map(requirement => { const [kind, what] = requirement.split(':'); return `<li>${escapeHtml(REQUIREMENT_TEXT[kind]?.(what) || requirement)}</li>`; }).join('')}</ul></dd>`);
  facts.push(`<dt>Leaves behind</dt><dd>${meta.creates.length ? meta.creates.map(kind => `<code>${escapeHtml(kind)}</code>`).join(', ') : 'Nothing'}${meta.cleanup_note ? `. ${escapeHtml(meta.cleanup_note)}` : ''}</dd>`);
  if (meta.handoffs?.length) facts.push(`<dt>Dashboard steps</dt><dd>${meta.handoffs.map(handoff => escapeHtml(handoff.title || handoff.step)).join('; ')} (you confirm these on the dashboard)</dd>`);
  parts.push(`<dl class="docs-facts">${facts.join('')}</dl>`);
  parts.push(`<div class="docs-runner" data-example="${escapeHtml(entry.id)}" data-bundle="${escapeHtml(entry.url.replace(/\.html$/, '.json'))}">`);
  example.steps.forEach((step, index) => {
    parts.push(`<section class="docs-cell" data-cell="${index}"><h2>${index + 1}. ${escapeHtml(step.name.replace(/-/g, ' '))}</h2>${step.why ? `<p class="docs-why">${escapeHtml(step.why)}</p>` : ''}<pre data-language="${step.language}"><code>${escapeHtml(step.source)}</code></pre></section>`);
  });
  parts.push('</div>');
  if (example.transcript) {
    parts.push('<h2>What you should see</h2><p>From the last CI run on the local stack (ids and secrets replaced by placeholders):</p><ol class="docs-transcript">');
    for (const call of example.transcript.calls || []) parts.push(`<li><code>${escapeHtml(call.method)} ${escapeHtml(String(call.url || '').replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, ''))}</code> → ${escapeHtml(call.status)}${call.operation ? ` <a href="${escapeHtml(safeHref(context.url(call.operation) || '#'))}" data-ref="${escapeHtml(call.operation)}">reference</a>` : ''}${call.charged ? ` <span class="muted">(${call.charged} µ$)</span>` : ''}</li>`);
    for (const handoff of example.transcript.handoffs || []) parts.push(`<li>On the dashboard: ${escapeHtml(handoff.title)} <span class="muted">(after step ${handoff.after + 1}; CI made <code>${escapeHtml(handoff.method)} ${escapeHtml(handoff.path)}</code> as the owner)</span></li>`);
    parts.push('</ol>');
    if (example.transcript.output?.length) parts.push(`<pre class="docs-output"><code>${escapeHtml(example.transcript.output.join('\n'))}</code></pre>`);
  }
  if (example.readonly.length) {
    parts.push('<h2>In other languages</h2><p>Tested in CI; run them on your own machine.</p><ul>');
    for (const item of example.readonly) parts.push(`<li><a href="${escapeHtml(safeHref(context.sourceUrl ? context.sourceUrl(item.file) : item.file))}">${escapeHtml(item.file.split('/').pop())}</a> (${escapeHtml(item.language)})${item.run ? `: <code>${escapeHtml(item.run)}</code>` : ''}</li>`);
    parts.push('</ul>');
  }
  parts.push(relatedHtml(entry, context));
  return parts.join('\n');
}
