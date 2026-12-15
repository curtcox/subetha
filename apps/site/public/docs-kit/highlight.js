/**
 * Light syntax colouring for JavaScript, JSON, HTTP and shell blocks: comments, strings, numbers
 * and keywords. Text is escaped first, then wrapped in spans; nothing from the code is ever
 * interpreted as markup.
 */
import { escapeHtml } from './escape.js';

const KEYWORDS = /\b(?:async|await|break|case|catch|class|const|continue|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|let|new|null|of|return|switch|this|throw|true|try|typeof|undefined|var|void|while|yield)\b/;
const PATTERNS = {
  javascript: [['c', /\/\/[^\n]*|\/\*[\s\S]*?\*\//], ['s', /`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/], ['n', /\b\d+(?:\.\d+)?\b/], ['k', KEYWORDS]],
  json: [['s', /"(?:\\.|[^"\\\n])*"/], ['n', /-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/], ['k', /\b(?:true|false|null)\b/]],
  http: [['c', /#[^\n]*/], ['k', /^(?:GET|POST|PUT|PATCH|DELETE|HEAD)\b/m], ['s', /"(?:\\.|[^"\\\n])*"/], ['v', /\{\{[^}]+\}\}/]],
  sh: [['c', /#[^\n]*/], ['s', /'[^']*'|"(?:\\.|[^"\\])*"/], ['k', /\b(?:dba|curl|node|npm|export|if|then|fi|for|do|done)\b/]]
};

/**
 * Highlight code as HTML.
 * @param {string} code
 * @param {string} language javascript, json, http or sh
 * @returns {string} escaped HTML with <span class="tok-…"> wrappers
 */
export function highlight(code, language) {
  const patterns = PATTERNS[language === 'js' || language === 'mjs' ? 'javascript' : language === 'bash' || language === 'shell' ? 'sh' : language];
  if (!patterns) return escapeHtml(code);
  const combined = new RegExp(patterns.map(([, pattern]) => `(${pattern.source})`).join('|'), 'gm');
  let out = ''; let last = 0; let match;
  while ((match = combined.exec(code))) {
    if (match[0] === '') { combined.lastIndex += 1; continue; }
    const index = match.slice(1).findIndex(group => group !== undefined);
    out += escapeHtml(code.slice(last, match.index)) + `<span class="tok-${patterns[index][0]}">${escapeHtml(match[0])}</span>`;
    last = combined.lastIndex;
  }
  return out + escapeHtml(code.slice(last));
}

/** Colour every <pre data-language> block under root that has not been coloured yet. */
export function highlightAll(root = document) {
  for (const pre of root.querySelectorAll('pre[data-language]:not([data-highlighted])')) {
    const code = pre.querySelector('code') || pre;
    code.innerHTML = highlight(code.textContent, pre.dataset.language);
    pre.dataset.highlighted = '';
  }
}
