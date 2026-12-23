// The page's side of a problem report: a dialog that shows exactly what would be sent, and an offer
// after an error. It uses no inline styles or markup strings, so it works under a strict CSP.
import { ReportSendError, type BuiltReport, type Reporter } from "./reporter.ts";

export interface DialogOptions {
  /** Who reads reports, e.g. "the people who run example.com". */
  readers?: string;
  /** How long the topic keeps them. */
  days?: number;
}

const CSS = `
:host { all: initial; font: 16px/1.45 system-ui, sans-serif; color-scheme: light dark; }
dialog, .offer { box-sizing: border-box; color: CanvasText; background: Canvas; border: 1px solid GrayText; border-radius: 10px; }
dialog { width: min(40rem, calc(100vw - 1.5rem)); max-height: calc(100dvh - 1.5rem); overflow: auto; padding: 1.1rem; }
dialog::backdrop { background: rgb(0 0 0 / .45); }
.offer { position: fixed; z-index: 2147483000; inset: auto .75rem .75rem auto; max-width: min(24rem, calc(100vw - 1.5rem)); padding: .8rem 1rem; box-shadow: 0 4px 18px rgb(0 0 0 / .25); }
h2 { font-size: 1.2rem; margin: 0 0 .5rem; } p { margin: .5rem 0; } label, summary { font-weight: 600; }
textarea { box-sizing: border-box; display: block; width: 100%; min-height: 5rem; margin: .3rem 0 .8rem; padding: .5rem; font: inherit; }
pre { max-height: 14rem; overflow: auto; margin: .4rem 0; padding: .6rem; border: 1px solid GrayText; border-radius: 6px; font: 12px/1.4 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .8rem; }
button { min-height: 2.75rem; padding: 0 1rem; font: inherit; border: 1px solid GrayText; border-radius: 8px; color: ButtonText; background: ButtonFace; cursor: pointer; }
button.main { font-weight: 600; color: Canvas; background: CanvasText; } button:disabled { opacity: .6; cursor: default; }
:focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }`;

type Child = Node | string;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

/** An element of ours in the page, with styles neither side can leak. */
function host(label: string): { root: ShadowRoot; remove: () => void } {
  const h = el("div");
  h.dataset.subethaReport = label;
  const root = h.attachShadow({ mode: "open" }), sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];
  document.body.append(h);
  return { root, remove: () => h.remove() };
}

const open = new WeakSet<Reporter>();

/** Opens the dialog. Resolves with the report number if one was sent, or null. */
export function openReportDialog(reporter: Reporter, o: DialogOptions = {}): Promise<string | null> {
  if (!reporter.enabled || open.has(reporter)) return Promise.resolve(null);
  open.add(reporter);
  const back = document.activeElement as HTMLElement | null, { root, remove } = host("dialog");
  let built: BuiltReport = reporter.build(), sent: string | null = null;
  const { id } = built;

  const note = el("textarea", { id: "note", maxLength: 4000 }), shown = el("pre", { tabIndex: 0 }), status = el("p");
  status.setAttribute("role", "status");
  shown.setAttribute("aria-label", "What will be sent");
  const show = () => { shown.textContent = built.text; };
  // The preview is the report itself: typing rebuilds it, and Send sends what is on screen.
  note.addEventListener("input", () => { built = reporter.build(note.value, id); show(); });
  show();

  const send = el("button", { type: "button", className: "main", textContent: "Send report" });
  const copy = el("button", { type: "button", textContent: "Copy" }), save = el("button", { type: "button", textContent: "Save as a file" });
  const close = el("button", { type: "button", textContent: "Cancel" });
  const noteLabel = el("label", { htmlFor: "note", textContent: "What went wrong? (optional)" });
  const details = el("details", { open: true }, el("summary", { textContent: "Exactly what will be sent" }), shown);
  const heading = el("h2", { id: "title", textContent: "Report a problem" });
  const intro = el("p", { textContent: `Nothing has been sent yet. Only ${o.readers ?? `the people who run ${reporter.app}`} can read a report, and it is deleted after ${o.days ?? 30} days. Passwords, keys and codes are removed, but check the text below for anything private.` });
  const dialog = el("dialog", {}, heading, intro, noteLabel, note, details, status, el("div", { className: "row" }, send, copy, save, close));
  dialog.setAttribute("aria-labelledby", "title");

  send.addEventListener("click", async () => {
    send.disabled = note.disabled = true;
    status.textContent = "Sending…";
    try {
      const r = await reporter.send(built);
      sent = r.id;
      heading.textContent = "Report sent";
      status.textContent = `Thank you. The report number is ${r.id}. Quote it if you ask about this, or to have the report deleted. It is kept until ${new Date(r.expires * 1000).toLocaleDateString()}.`;
      for (const e of [intro, noteLabel, note, send]) e.remove();
      details.querySelector("summary")!.textContent = "What was sent";
      details.open = false;
      close.textContent = "Close";
      close.focus();
    } catch (e) {
      status.textContent = e instanceof ReportSendError ? e.message : "The report couldn't be sent. You can copy or save it instead.";
      send.disabled = note.disabled = false;
    }
  });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(built.text);
      status.textContent = "Copied.";
    } catch {
      details.open = true;
      getSelection()?.selectAllChildren(shown);
      status.textContent = "Your browser didn't allow copying. The text is selected: copy it yourself.";
    }
  });
  save.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([built.text], { type: "application/json" }));
    el("a", { href: url, download: `problem-report-${built.id}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    status.textContent = "Saved.";
  });
  close.addEventListener("click", () => dialog.close());

  root.append(dialog);
  dialog.showModal();
  note.focus();
  return new Promise((done) => dialog.addEventListener("close", () => {
    open.delete(reporter);
    remove();
    back?.focus?.();
    done(sent);
  }));
}

const declined = new WeakSet<Reporter>();

/** A small offer after an error. Nothing is sent by accepting: it opens the dialog. Declining lasts until the page is reloaded. */
export function offerReport(reporter: Reporter, o: DialogOptions = {}): void {
  if (!reporter.enabled || declined.has(reporter) || open.has(reporter) || document.querySelector("[data-subetha-report]")) return;
  const { root, remove } = host("offer");
  const yes = el("button", { type: "button", className: "main", textContent: "Report it…" }), no = el("button", { type: "button", textContent: "Not now" });
  yes.addEventListener("click", () => { remove(); void openReportDialog(reporter, o); });
  no.addEventListener("click", () => { declined.add(reporter); remove(); });
  const box = el("div", { className: "offer" }, el("p", { textContent: "Something went wrong. Would you like to report it? You'll see what is sent first." }), el("div", { className: "row" }, yes, no));
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", "Report a problem");
  box.setAttribute("aria-live", "polite");
  root.append(box);
}

/** Records the page's uncaught errors, and offers a report after each. Returns how to stop. */
export function watchErrors(reporter: Reporter, o: DialogOptions & { offer?: boolean | (() => void) } = {}): () => void {
  const seen = (e: unknown) => { reporter.error(e); if (typeof o.offer === "function") o.offer(); else if (o.offer !== false && document.body) offerReport(reporter, o); };
  // Another site's script, or an extension's, reports only "Script error." with nothing to act on.
  const onError = (e: ErrorEvent) => { if (e.error || e.filename) seen(e.error ?? e.message); };
  const onRejection = (e: PromiseRejectionEvent) => { if ((e.reason as { name?: string } | null)?.name !== "AbortError") seen(e.reason); };
  addEventListener("error", onError);
  addEventListener("unhandledrejection", onRejection);
  return () => { removeEventListener("error", onError); removeEventListener("unhandledrejection", onRejection); };
}
