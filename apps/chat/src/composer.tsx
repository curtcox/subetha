// The message composer: CodeMirror 6 editing SubEtha Markdown source (CHAT_PLAN §3.3), with
// autocomplete for @member, #channel and :emoji:, highlighted references, and pasted permalinks
// turned into `#channel/ID` references. Enter sends; Shift+Enter starts a new line.
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, insertNewline } from "@codemirror/commands";
import { EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, keymap, MatchDecorator, placeholder as placeholderExt, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { MENTION_KEYWORDS, parsePermalink, type ChatChannel, type ChatMember } from "@subetha/sdk/chat";
import { searchEmoji } from "./emoji.ts";

export interface ComposerData {
  ws: string;
  members: ChatMember[];
  channels: ChatChannel[];
}

/** Completions for the reference being typed before the cursor, or null. */
export function completeReference(text: string, data: ComposerData): { from: number; options: Completion[] } | null {
  const m = /(^|[^\w@.#&/])([@#:])([\w+-]*)$/.exec(text);
  if (!m) return null;
  const sigil = m[2]!, q = m[3]!.toLowerCase();
  const from = text.length - m[3]!.length - 1;
  let options: Completion[] = [];
  if (sigil === "@") {
    options = [
      ...data.members.filter((x) => x.handle.startsWith(q) || (x.name ?? "").toLowerCase().includes(q))
        .map((x) => ({ label: `@${x.handle}`, detail: x.name ?? (x.kind !== "human" ? x.kind : undefined), apply: `@${x.handle} `, type: "variable" })),
      ...MENTION_KEYWORDS.filter((k) => k.startsWith(q)).map((k) => ({ label: `@${k}`, detail: "notify the channel", apply: `@${k} `, type: "keyword", boost: -1 })),
    ];
  } else if (sigil === "#") {
    options = data.channels.filter((c) => c.name.includes(q) && !c.archived)
      .map((c) => ({ label: `#${c.name}`, detail: c.private ? "private" : c.topic_line || c.description || undefined, apply: `#${c.name} `, type: "class" }));
  } else {
    if (q.length < 2) return null;
    options = searchEmoji(q).map((e) => ({ label: `:${e.name}:`, detail: e.emoji, apply: `:${e.name}: `, type: "constant" }));
  }
  return options.length ? { from, options } : null;
}

/** A pasted permalink to this site, as the in-text reference (spec/chat.md §7). */
export function permalinkReference(pasted: string, ws: string, origin: string): string | null {
  const text = pasted.trim();
  if (/\s/.test(text) || !text.startsWith(origin + "/chat/")) return null;
  const p = parsePermalink(text);
  if (!p) return null;
  const prefix = p.workspace === ws ? "" : `@${p.workspace}/`;
  if (!("id" in p)) return `#${prefix}${p.channel}`;
  return `#${prefix}${p.channel}/${p.reply ?? p.id}`;
}

const refMark = (cls: string) => Decoration.mark({ class: cls });
const marks = { "@": refMark("cm-ref-mention"), "#": refMark("cm-ref-channel"), ":": refMark("cm-ref-emoji") };
const refHighlighter = new MatchDecorator({
  regexp: /(^|[^\w@.#&/])(@[A-Za-z0-9-]+|#(?:@[a-z0-9-]+\/)?[A-Za-z][\w-]*(?:\/[0-9A-Za-z]{26})?|:[a-z0-9_+-]{1,64}:)/g,
  decorate: (add, from, to, match) => add(from + match[1]!.length, to, marks[match[2]![0] as "@" | "#" | ":"]),
});
const refs = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = refHighlighter.createDeco(view); }
  update(u: ViewUpdate) { this.decorations = refHighlighter.updateDeco(u, this.decorations); }
}, { decorations: (v) => v.decorations });

export function Composer(props: { data: ComposerData; placeholder: string; label: string; onSend: (text: string) => Promise<boolean>; autoFocus?: boolean; extra?: ComponentChildren }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const [busy, setBusy] = useState(false);

  const submit = () => {
    const v = view.current;
    if (!v || busy) return true;
    const text = v.state.doc.toString();
    if (!text.trim()) return true;
    setBusy(true);
    void latest.current.onSend(text).then((ok) => {
      setBusy(false);
      // Clear only what was sent, in case the person kept typing.
      if (ok && view.current?.state.doc.toString() === text) view.current.dispatch({ changes: { from: 0, to: view.current.state.doc.length, insert: "" } });
      view.current?.focus();
    });
    return true;
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  useEffect(() => {
    const source = (ctx: CompletionContext): CompletionResult | null => {
      const line = ctx.state.doc.lineAt(ctx.pos);
      const before = line.text.slice(0, ctx.pos - line.from);
      const r = completeReference(before, latest.current.data);
      if (!r) return null;
      return { from: line.from + r.from, options: r.options, validFor: /^[@#:][\w+-]*$/ };
    };
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        extensions: [
          history(),
          EditorView.lineWrapping,
          placeholderExt(props.placeholder),
          EditorView.contentAttributes.of({ "aria-label": props.label, "aria-multiline": "true" }),
          autocompletion({ override: [source], icons: false }),
          Prec.high(keymap.of([
            { key: "Enter", run: () => submitRef.current() },
            { key: "Shift-Enter", run: insertNewline },
          ])),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          refs,
          EditorView.domEventHandlers({
            paste: (e, view) => {
              const ref = permalinkReference(e.clipboardData?.getData("text/plain") ?? "", latest.current.data.ws, location.origin);
              if (!ref) return false;
              e.preventDefault();
              view.dispatch(view.state.replaceSelection(ref + " "));
              return true;
            },
          }),
        ],
      }),
    });
    view.current = v;
    if (props.autoFocus) v.focus();
    return () => { v.destroy(); view.current = null; };
  }, []);

  return (
    <div class={`composer${busy ? " busy" : ""}`}>
      <div class="editor" ref={host} />
      <div class="composer-bar">
        {props.extra}
        <span class="hint muted">**bold** _italic_ `code` · @ # : to reference · Shift+Enter for a new line</span>
        <button class="send" onClick={() => submit()} disabled={busy}>Send</button>
      </div>
    </div>
  );
}
