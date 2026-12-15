/**
 * The docs for agents (todo/interactive_docs.md DX10), for any site that publishes the kit's
 * files: the `docs_search` MCP tool and one MCP prompt per docs example, answered from the static
 * files the docs build publishes (/docs/search-index*.json, /docs/manifest*.json,
 * /docs/examples/<slug>.json). The site supplies `load(path)`, which reads one of those files (an
 * assets binding, a fetch, the file system); nothing here touches the network or a platform API.
 */
import { prepare, search } from './search.js';

const MAX_LIMIT = 25;

/** A refusal with an error code and HTTP status, for the site to map onto its own error type. */
export class DocsMcpError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const check = (condition, code, message, status) => { if (!condition) throw new DocsMcpError(code, message, status); };

/**
 * The `docs_search` tool definition for tools/list.
 * @param {string} siteName shown in the description, e.g. "hashbin.org"
 */
export function docsSearchTool(siteName) {
  return {
    name: 'docs_search',
    title: 'Search the docs',
    description: `Search ${siteName}'s docs: concepts, API operations, error codes, prices, MCP tools, guides and examples. Free. Returns ids, titles, summaries and links.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: 'What to look for, in words or an id such as an error code' },
        kind: { type: 'string', description: 'Only entries of this kind: operation, concept, error, price, tool, guide or example' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: 10 }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  };
}

const promptName = id => `example_${id.split('/')[1].replace(/-/g, '_')}`;

/**
 * The docs answers for one site.
 * @param {object} options
 * @param {(path: string) => Promise<object>} options.load reads a published docs file as JSON;
 *   throw (or reject) when it is missing
 * @param {string} options.siteName e.g. "hashbin.org", used in prompt text
 * @param {() => string} [options.cacheKey] a value that changes with each deploy; the search index
 *   is read once per key
 * @param {boolean} [options.runnerLive] once the site's in-page runner is on (Run and Preview work)
 */
export function createDocsMcp({ load, siteName, cacheKey = () => 'static', runnerLive = false }) {
  let cached = null;
  const read = async path => {
    try { return await load(path); } catch (error) { throw error instanceof DocsMcpError ? error : new DocsMcpError('docs_unavailable', `${path} is not available`, 503); }
  };
  async function corpus() {
    const key = cacheKey();
    if (cached?.key === key) return cached;
    const head = await read('/docs/search-index.json');
    const parts = head.shards ? await Promise.all(head.shards.map(read)) : [head];
    cached = { key, corpus: prepare(parts.flatMap(part => part.records || [])), synonyms: head.synonyms || {}, origin: head.origin };
    return cached;
  }
  async function examples() {
    const head = await read('/docs/manifest.json');
    const shards = (head.shards || []).filter(path => path.includes('example'));
    const parts = shards.length ? await Promise.all(shards.map(read)) : [head];
    return { origin: head.origin, entries: parts.flatMap(part => part.entries || []).filter(entry => entry.kind === 'example') };
  }
  const absolute = (url, origin) => /^https:/.test(url) ? url : `${origin}${url}`;

  return {
    /**
     * docs_search: ranked like the docs' search box.
     * @param {{ query: string, kind?: string, limit?: number }} args
     */
    async search({ query, kind, limit = 10 } = {}) {
      check(typeof query === 'string' && query.trim() && query.length <= 200, 'invalid_arguments', 'query is 1–200 characters');
      check(kind === undefined || /^[a-z]{1,20}$/.test(kind), 'invalid_arguments', 'kind is an entry kind such as operation, concept, error or example');
      const count = Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(limit) ? limit : 10));
      const { corpus: records, synonyms, origin } = await corpus();
      const found = search(records, query, { synonyms, limit: count, filter: kind ? record => record.kind === kind : undefined });
      return { query, results: found.map(({ record }) => ({ id: record.id, kind: record.kind, title: record.title, summary: record.summary || '', url: absolute(record.url, origin) })) };
    },

    /** prompts/list: one prompt per docs example. */
    async listPrompts() {
      const { entries } = await examples();
      return entries.map(entry => ({ name: promptName(entry.id), title: entry.title, description: `Docs example ${entry.id}: ${entry.summary || entry.title}` }));
    },

    /**
     * prompts/get: the example's steps and how to run it, as one user message.
     * @param {string} name a name from listPrompts
     */
    async getPrompt(name) {
      check(typeof name === 'string' && /^example_[a-z0-9_]{1,64}$/.test(name), 'invalid_arguments', 'Unknown prompt');
      const { origin, entries } = await examples();
      const entry = entries.find(item => promptName(item.id) === name);
      check(entry, 'invalid_arguments', 'Unknown prompt');
      const bundle = await read(`/docs/examples/${entry.id.split('/')[1]}.json`);
      const actions = [...new Set((bundle.grants || []).flatMap(grant => grant.actions || []))];
      const text = [
        `Walk me through the ${siteName} docs example "${bundle.title}" (${bundle.id}).`,
        bundle.summary,
        `It calls ${bundle.uses.filter(id => id.includes(':op/')).join(', ') || 'no API operation'}${actions.length ? ` with a credential granting ${actions.join(', ')}` : ''}, and spends at most ${bundle.cost ?? 0} µ$ on the account that runs it.`,
        runnerLive
          ? `To run it, open ${absolute(entry.url, origin)} and press Run on production (every billable call is priced and waits for confirmation there), or Preview to replay the run CI recorded at no cost. Do not send these requests yourself without telling me what each costs first.`
          : `Its page, ${absolute(entry.url, origin)}, shows these steps and what the last CI run returned; the in-page runner is not live yet. If I ask you to run it, quote each billable call with ?dry_run=1 and tell me what it costs before sending it.`,
        '',
        ...bundle.steps.flatMap((step, index) => [`Step ${index + 1}: ${step.name} (${step.language})`, `\`\`\`${step.language}`, step.source.trimEnd(), '```', ''])
      ].join('\n');
      return { description: `Docs example ${bundle.id}`, messages: [{ role: 'user', content: { type: 'text', text } }] };
    },

    /** Forget the cached index (tests). */
    reset() { cached = null; }
  };
}
