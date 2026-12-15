/** Escaping helpers: every dynamic string the kit puts into HTML goes through one of these. */

/**
 * Escape a value for HTML text or a quoted attribute.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

/**
 * A URL safe to put in an href: relative, http(s) or mailto only (no javascript:, data:, …).
 * @param {string} url
 * @returns {string} the URL, or '#' when it is not allowed
 */
export function safeHref(url) {
  const value = String(url ?? '').trim();
  if (/^(https?:|mailto:)/i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '#';
  if (value.startsWith('//')) return '#';
  return value;
}
