/**
 * An example page's interactive part (todo/interactive_docs.md §5): an editor per cell, Reset,
 * Diff and Share, and the runner. The reader's code never runs on this page: Run and Preview
 * send the cells to the runner's trusted frame on its own registrable domain, which runs them in
 * a network-less sandboxed frame and does all signing, pricing and confirmation itself (§5.1).
 * Messages are accepted only from that frame's window and origin.
 */
import { mount } from './editor.js';
import { diffHtml, changed } from './diff.js';
import { encodeShare, decodeShare } from './share.js';
import { httpForms } from './runner-core.js';
import { escapeHtml } from './escape.js';
import { highlightAll } from './highlight.js';

export const RUNNER_PROTOCOL = 1;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Where the runner is: the site's kit-config.json, or on a local docs server only, a local runner
 * named by ?runner= (remembered for the session).
 * @returns {Promise<string | null>}
 */
export async function runnerOrigin(fetcher = fetch, where = location) {
  if (LOCAL.test(where.hostname)) {
    const asked = new URLSearchParams(where.search).get('runner') || sessionStorage.getItem('dba-docs-runner');
    if (asked && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(asked)) { sessionStorage.setItem('dba-docs-runner', asked); return asked; }
  }
  try {
    const config = await (await fetcher('/docs/kit-config.json')).json();
    return config.runner?.enabled && /^https:\/\/[^/]+$/.test(config.runner.origin) ? config.runner.origin : null;
  } catch { return null; }
}

const storageKey = id => `dba-docs-edits:${id}`;
function savedEdits(id) { try { return JSON.parse(localStorage.getItem(storageKey(id)) || '{}'); } catch { return {}; } }

/**
 * Mount the example UI.
 * @param {HTMLElement} host the .docs-runner element (data-bundle: the example's JSON bundle)
 */
export async function mountExample(host) {
  const bundle = await (await fetch(host.dataset.bundle)).json();
  const origin = await runnerOrigin();
  const edits = savedEdits(bundle.id);
  const editors = [];
  host.classList.add('docs-example-ui');
  for (const section of host.querySelectorAll('.docs-cell')) {
    const index = Number(section.dataset.cell);
    const step = bundle.steps[index];
    const pre = section.querySelector('pre');
    const holder = document.createElement('div');
    pre.replaceWith(holder);
    const editor = mount(holder, {
      value: edits[index] ?? step.source, language: step.language, label: `Step ${index + 1}: ${step.name}`,
      onChange: value => { const all = savedEdits(bundle.id); if (value === step.source) delete all[index]; else all[index] = value; localStorage.setItem(storageKey(bundle.id), JSON.stringify(all)); }
    });
    editors[index] = editor;
    if (step.language === 'http') {
      const forms = document.createElement('details');
      forms.innerHTML = '<summary>As <code>dba curl</code> and <code>fetch</code></summary><pre data-language="sh"><code></code></pre><pre data-language="javascript"><code></code></pre>';
      const refresh = () => { try { const f = httpForms(editor.getValue()); const [a, b] = forms.querySelectorAll('code'); a.textContent = f.curl; b.textContent = f.fetch; forms.querySelectorAll('pre').forEach(p => delete p.dataset.highlighted); highlightAll(forms); } catch { /* shown once valid */ } };
      forms.addEventListener('toggle', refresh);
      holder.after(forms);
    }
  }
  const toolbar = document.createElement('div');
  toolbar.className = 'docs-toolbar';
  toolbar.innerHTML = `<button type="button" data-act="run"${origin ? '' : ' disabled'}>Run on production</button><button type="button" class="secondary" data-act="preview"${origin ? '' : ' disabled'}>Preview</button><button type="button" class="secondary" data-act="reset">Reset</button><button type="button" class="secondary" data-act="diff">Diff</button><button type="button" class="secondary" data-act="share">Share</button><span class="muted docs-toolbar-status" aria-live="polite"></span>`;
  const panel = document.createElement('div');
  host.after(toolbar, panel);
  const status = toolbar.querySelector('.docs-toolbar-status');
  if (!origin) status.textContent = 'The runner is not available here yet: read the cells and what CI saw below.';
  const sources = () => bundle.steps.map((step, index) => editors[index]?.getValue() ?? step.source);

  // A shared link: show what changed, load it only on request, then run only on another click.
  const fragment = /^#edits=([A-Za-z0-9_-]+)$/.exec(location.hash);
  if (fragment) {
    const shared = await decodeShare(fragment[1], bundle.id);
    const banner = document.createElement('div');
    banner.className = 'docs-banner';
    if (!shared) banner.textContent = 'This link carries code edits that could not be read; the published code is shown.';
    else {
      banner.innerHTML = `<p><strong>Someone else changed this code.</strong> Read the changes before you load or run them.</p>${Object.entries(shared).map(([index, source]) => `<p>Step ${Number(index) + 1}</p><pre class="docs-diff">${diffHtml(bundle.steps[index]?.source ?? '', source)}</pre>`).join('')}<button type="button">Load these changes into the editor</button>`;
      banner.querySelector('button').addEventListener('click', () => { for (const [index, source] of Object.entries(shared)) editors[index]?.setValue(source); banner.querySelector('button').remove(); banner.append('Loaded. Nothing has run; press Run or Preview when you are ready.'); });
    }
    host.before(banner);
  }

  let frame = null; let ready = null; let running = false;
  const ensureFrame = () => ready ||= new Promise((resolve, reject) => {
    frame = document.createElement('iframe');
    frame.className = 'docs-runner-frame';
    frame.title = 'Example runner (devicebasedauth.org docs runner)';
    frame.src = `${origin}/`;
    frame.referrerPolicy = 'origin';
    // The runner may still be starting when it loads: say hello until it answers.
    const hello = () => frame.contentWindow?.postMessage({ type: 'hello', protocol: RUNNER_PROTOCOL }, origin);
    const retry = setInterval(hello, 300);
    const timer = setTimeout(() => { clearInterval(retry); reject(new Error('the runner did not answer')); }, 20000);
    window.addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== origin || typeof event.data !== 'object') return;
      const message = event.data;
      if (message.type === 'ready' && message.protocol === RUNNER_PROTOCOL) { clearTimeout(timer); clearInterval(retry); resolve(); }
      if (message.type === 'height' && Number.isFinite(message.px)) frame.style.height = `${Math.min(4000, Math.max(160, message.px))}px`;
      if (message.type === 'done') { running = false; status.textContent = message.ok ? 'Finished.' : `Stopped: ${message.error || 'see the runner'}`; }
    });
    frame.addEventListener('load', hello);
    panel.replaceChildren(frame);
  });
  const start = async mode => {
    if (running) return;
    try {
      status.textContent = 'Starting the runner…';
      await ensureFrame();
      running = true;
      status.textContent = mode === 'preview' ? 'Previewing from the recorded run…' : 'Running on production with your account…';
      frame.contentWindow.postMessage({ type: 'run', protocol: RUNNER_PROTOCOL, mode, example: { ...bundle, steps: bundle.steps.map((step, index) => ({ ...step, source: sources()[index] })) } }, origin);
    } catch (error) { status.textContent = `The runner could not start: ${error.message}`; }
  };
  toolbar.addEventListener('click', async event => {
    const act = event.target.closest('button')?.dataset.act;
    if (act === 'run' || act === 'preview') start(act === 'run' ? 'live' : 'preview');
    if (act === 'reset') { bundle.steps.forEach((step, index) => editors[index]?.setValue(step.source)); localStorage.removeItem(storageKey(bundle.id)); status.textContent = 'Reset to the published code.'; }
    if (act === 'diff') {
      const diffs = bundle.steps.map((step, index) => [index, step.source, sources()[index]]).filter(([, a, b]) => changed(a, b));
      panel.innerHTML = diffs.length ? diffs.map(([index, a, b]) => `<p>Step ${index + 1}</p><pre class="docs-diff">${diffHtml(a, b)}</pre>`).join('') : '<p>No changes from the published code.</p>';
      frame = null; ready = null;
    }
    if (act === 'share') {
      const cells = Object.fromEntries(bundle.steps.map((step, index) => [index, sources()[index]]).filter(([index, source]) => source !== bundle.steps[index].source));
      if (!Object.keys(cells).length) { status.textContent = 'Nothing changed to share.'; return; }
      const url = `${location.origin}${location.pathname}#edits=${await encodeShare(bundle.id, cells)}`;
      await navigator.clipboard?.writeText(url).catch(() => {});
      status.innerHTML = `Copied a link with your changes (they stay in the link, not on a server): <a href="${escapeHtml(url)}">share link</a>`;
    }
    if (act === 'stop' && frame) frame.contentWindow.postMessage({ type: 'stop', protocol: RUNNER_PROTOCOL }, origin);
  });
}
