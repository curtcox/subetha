/**
 * The kit's editor (todo/interactive_docs.md §5.4, Q4): a <textarea> over a coloured copy of its
 * text, with a line-number gutter and Tab indentation. Behind one small interface, so CodeJar or
 * CodeMirror could replace it without touching the runner:
 *   const editor = mount(el, { value, language, readOnly, onChange });
 *   editor.getValue(); editor.setValue(text); editor.destroy();
 * Tab indents; Escape then Tab moves focus on, so the editor never traps the keyboard.
 */
import { highlight } from './highlight.js';

/**
 * @param {HTMLElement} el container
 * @param {{ value?: string, language?: string, readOnly?: boolean, onChange?: (value: string) => void, label?: string }} options
 */
export function mount(el, options = {}) {
  const root = document.createElement('div');
  root.className = 'docs-editor';
  const gutter = document.createElement('pre'); gutter.className = 'docs-editor-gutter'; gutter.setAttribute('aria-hidden', 'true');
  const stack = document.createElement('div'); stack.className = 'docs-editor-stack';
  const shown = document.createElement('pre'); shown.setAttribute('aria-hidden', 'true');
  const code = document.createElement('code'); shown.append(code);
  const area = document.createElement('textarea');
  area.spellcheck = false; area.autocapitalize = 'off'; area.setAttribute('autocomplete', 'off'); area.setAttribute('autocorrect', 'off');
  area.setAttribute('aria-label', options.label || 'Code');
  area.readOnly = Boolean(options.readOnly);
  stack.append(shown, area); root.append(gutter, stack); el.append(root);
  let escaped = false;
  const render = () => {
    const value = area.value;
    code.innerHTML = `${highlight(value, options.language || 'javascript')}\n`;
    const lines = value.split('\n').length;
    gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
    area.rows = Math.max(3, lines + 1);
  };
  const sync = () => { shown.scrollTop = area.scrollTop; shown.scrollLeft = area.scrollLeft; gutter.scrollTop = area.scrollTop; };
  area.addEventListener('input', () => { render(); options.onChange?.(area.value); });
  area.addEventListener('scroll', sync);
  area.addEventListener('keydown', event => {
    if (event.key === 'Escape') { escaped = true; return; }
    if (event.key !== 'Tab' || escaped || area.readOnly) { escaped = false; return; }
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = area;
    if (event.shiftKey) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      if (value.slice(lineStart, lineStart + 2) === '  ') { area.setRangeText('', lineStart, lineStart + 2, 'preserve'); area.selectionStart = area.selectionEnd = Math.max(lineStart, start - 2); }
    } else area.setRangeText('  ', start, end, 'end');
    render(); options.onChange?.(area.value);
  });
  area.value = options.value || '';
  render();
  return {
    getValue: () => area.value,
    setValue(value) { area.value = value; render(); },
    focus: () => area.focus(),
    textarea: area,
    destroy: () => root.remove()
  };
}
