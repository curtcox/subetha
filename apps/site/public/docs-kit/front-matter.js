/**
 * The front matter of concept files and Markdown pages (spec/docs-manifest.md §4): a small,
 * strict subset of YAML, so no YAML library is needed in any of the four repos.
 *
 *   key: plain or "quoted" scalar     key: [a, b, "c d"]     key:            (a map, one level:
 *                                                              child: value    two-space indent)
 *   key:                              (a list)
 *     - a
 *
 * Numbers, true/false and null are typed; everything else is a string. Anything else is an error.
 */

function scalar(raw, where) {
  const value = raw.trim();
  if (value === '') return '';
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { throw new Error(`${where}: bad quoted string`); }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new Error(`${where}: bad quoted string`);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new Error(`${where}: unclosed list`);
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const items = []; let current = ''; let quote = null;
    for (const char of inner) {
      if (quote) { current += char; if (char === quote) quote = null; continue; }
      if (char === '"' || char === "'") { quote = char; current += char; continue; }
      if (char === ',') { items.push(scalar(current, where)); current = ''; continue; }
      current += char;
    }
    items.push(scalar(current, where));
    return items;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/**
 * Parse front-matter YAML (without the --- fences).
 * @param {string} text
 * @param {string} [name] file name for error messages
 * @returns {object}
 */
export function parseYaml(text, name = 'front matter') {
  const result = {};
  let parent = null; let parentKey = null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, index) => {
    const where = `${name}:${index + 1}`;
    if (!line.trim() || line.trim().startsWith('#')) return;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (indent === 0) {
      const match = /^([A-Za-z_][\w-]*):(.*)$/.exec(body);
      if (!match) throw new Error(`${where}: expected "key: value"`);
      parentKey = match[1];
      if (match[2].trim() === '') { result[parentKey] = null; parent = result; }
      else { result[parentKey] = scalar(match[2], where); parent = null; }
      return;
    }
    if (!parent || indent !== 2) throw new Error(`${where}: unexpected indentation`);
    if (body.startsWith('- ')) {
      if (result[parentKey] === null) result[parentKey] = [];
      if (!Array.isArray(result[parentKey])) throw new Error(`${where}: list item inside a map`);
      result[parentKey].push(scalar(body.slice(2), where));
      return;
    }
    const match = /^([A-Za-z_][\w-]*):(.*)$/.exec(body);
    if (!match) throw new Error(`${where}: expected "key: value"`);
    if (result[parentKey] === null) result[parentKey] = {};
    if (Array.isArray(result[parentKey])) throw new Error(`${where}: map key inside a list`);
    result[parentKey][match[1]] = scalar(match[2], where);
  });
  for (const [key, value] of Object.entries(result)) if (value === null && lines.some(l => l.startsWith(`${key}:`) && l.trim() === `${key}:`)) result[key] = {};
  return result;
}

/**
 * Split a document into its front matter and body.
 * @param {string} text
 * @param {string} [name]
 * @returns {{ data: object, body: string }}
 */
export function splitFrontMatter(text, name) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) throw new Error(`${name || 'document'}: unclosed front matter`);
  const after = normalized.indexOf('\n', end + 4);
  return { data: parseYaml(normalized.slice(4, end), name), body: after < 0 ? '' : normalized.slice(after + 1) };
}
