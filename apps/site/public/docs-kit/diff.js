/** A line diff (longest common subsequence), for "Diff" and shared-code banners. Pure. */
import { escapeHtml } from './escape.js';

/**
 * @param {string} before
 * @param {string} after
 * @returns {{ type: 'same' | 'add' | 'del', line: string }[]}
 */
export function lineDiff(before, after) {
  const a = before.split('\n'); const b = after.split('\n');
  const n = a.length; const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const out = []; let i = 0; let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', line: a[i] }); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) { out.push({ type: 'del', line: a[i] }); i += 1; }
    else { out.push({ type: 'add', line: b[j] }); j += 1; }
  }
  while (i < n) out.push({ type: 'del', line: a[i++] });
  while (j < m) out.push({ type: 'add', line: b[j++] });
  return out;
}

/** The diff as escaped HTML lines (+ added, − removed). */
export function diffHtml(before, after) {
  return lineDiff(before, after).map(({ type, line }) => `<span class="${type}">${type === 'add' ? '+ ' : type === 'del' ? '− ' : '  '}${escapeHtml(line)}</span>`).join('\n');
}

/** True when the two texts differ. */
export const changed = (before, after) => before !== after;
