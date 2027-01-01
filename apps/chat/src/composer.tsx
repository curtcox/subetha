// The message composer: CodeMirror 6 editing SubEtha Markdown source (CHAT_PLAN §3.3), with
// autocomplete for /commands, @member, #channel and :emoji:, highlighted references, and pasted permalinks
// turned into `#channel/ID` references. Enter sends; Shift+Enter starts a new line. Files can be
// attached with the paperclip, dropped on the composer or pasted; they upload right away and
// post with the message (spec/chat.md §3.6).
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { acceptCompletion, autocompletion, completionStatus, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, insertNewline } from "@codemirror/commands";
import { EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, keymap, MatchDecorator, placeholder as placeholderExt, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import {
  commandArgAt, completeCommandArgs, inCode, MENTION_KEYWORDS, parsePermalink,
  type ChatChannel, type ChatMember, type CommandArgsSchema,
} from "@subetha/sdk/chat";
import { plainLink } from "./address.ts";
import { searchEmoji, type CustomEmoji } from "./emoji.ts";
import { formatSize, kindOf, prepareAttachment, type PreparedAttachment, type UploadedFile } from "./media.ts";
import { EmojiPicker } from "./picker.tsx";
import { chatOrigins } from "./relay.ts";

export interface ComposerCommand {
  name: string;
  usage: string;
  description: string;
  args?: CommandArgsSchema | null;
}

export interface ComposerData {
  ws: string;
  members: ChatMember[];
  channels: ChatChannel[];
  emoji: CustomEmoji;
  /** Slash commands that run here (built in and registered). */
  commands?: ComposerCommand[];
}

interface Pending { key: number; name: string; size: number; type: string; preview?: string; status: "uploading" | "ready" | "error"; error?: string; attachment?: PreparedAttachment }
let pendingKey = 0;

/** Completions for the reference or /command (or its arguments) being typed at `offset`, or null. */
export function completeReference(
  text: string,
  data: ComposerData,
  opts: { offset?: number; explicit?: boolean } = {},
): { from: number; to?: number; options: Completion[]; validFor?: RegExp } | null {
  const offset = opts.offset ?? text.length;
  const before = text.slice(0, offset);
  if (inCode(text, offset)) return null;
  // A slash command, while its name is being typed at the start of the message.
  const cmd = /^\/([a-z0-9_-]*)$/.exec(before);
  if (cmd) {
    const q = cmd[1]!;
    const options = (data.commands ?? []).filter((c) => c.name.startsWith(q))
      .map((c) => ({ label: `/${c.name}`, detail: c.usage || undefined, info: c.description, apply: `/${c.name} `, type: "function" }));
    return options.length ? { from: 0, options, validFor: /^\/[a-z0-9_-]*$/ } : null;
  }
  const m = /(^|[^\w@.#&/])([@#:])([\w+-]*)$/.exec(before);
  if (m) {
    const sigil = m[2]!, q = m[3]!.toLowerCase();
    const from = before.length - m[3]!.length - 1;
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
      options = searchEmoji(q, data.emoji).map((e) => ({ label: `:${e.name}:`, detail: e.emoji ?? "custom", apply: `:${e.name}: `, type: "constant" }));
    }
    return options.length ? { from, options, validFor: /^[@#:][\w+-]*$/ } : null;
  }
  // Arguments of a leading `/command`: schema values/keys, or built-in channels/members/times.
  const at = commandArgAt(text, offset);
  if (!at) return null;
  const items = completeCommandArgs(at, { commands: data.commands, channels: data.channels, members: data.members });
  if (!items.length) return null;
  // Close the list once the user has finished typing the sole matching argument so Enter submits.
  if (!opts.explicit && items.length === 1 && at.query && items[0]!.insert.trim().replace(/^[@#]/, "").toLowerCase() === at.query.replace(/^[@#]/, "").toLowerCase()) {
    return null;
  }
  const options: Completion[] = items.map((i) => ({
    label: i.label,
    ...(i.detail ? { detail: i.detail } : {}),
    ...(i.description ? { info: i.description } : {}),
    apply: i.insert.endsWith("=") || i.insert.endsWith(" ") ? i.insert : `${i.insert} `,
    type: i.itemKind === "parameter" ? "property" : i.itemKind === "channel" ? "class" : i.itemKind === "member" ? "variable" : "enum",
  }));
  return { from: at.start, ...(at.end > offset ? { to: at.end } : {}), options, validFor: /^[A-Za-z0-9_.-]*$/ };
}

/** A pasted permalink on any of `origins`, as the in-text reference (spec/chat.md §7). */
export function permalinkReference(pasted: string, ws: string, origins: readonly string[]): string | null {
  const text = pasted.trim();
  if (/\s/.test(text) || !origins.some((o) => text.startsWith(o + "/chat/"))) return null;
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

export type FormatKind = "bold" | "italic" | "strike" | "code" | "codeblock" | "quote" | "list" | "link";

/** Applies a Markdown formatting action to `[from, to]` in `text`, returning the replacement and new selection. */
export function applyFormat(text: string, from: number, to: number, kind: FormatKind): { insert: string; selectFrom: number; selectTo: number } {
  const sel = text.slice(from, to);
  const wrap = (open: string, close = open) => {
    const insert = `${open}${sel}${close}`;
    return {
      insert,
      selectFrom: from + open.length,
      selectTo: from + open.length + sel.length,
    };
  };
  switch (kind) {
    case "bold": return wrap("**");
    case "italic": return wrap("_");
    case "strike": return wrap("~~");
    case "code": return wrap("`");
    case "codeblock": {
      const inner = sel || "";
      const insert = `\`\`\`\n${inner}\n\`\`\``;
      return { insert, selectFrom: from + 4, selectTo: from + 4 + inner.length };
    }
    case "quote": {
      const insert = (sel || "").split("\n").map((l) => `> ${l}`).join("\n");
      return { insert, selectFrom: from + 2, selectTo: from + insert.length };
    }
    case "list": {
      const insert = (sel || "").split("\n").map((l) => `- ${l}`).join("\n");
      return { insert, selectFrom: from + 2, selectTo: from + insert.length };
    }
    case "link": {
      if (sel) {
        const insert = `[${sel}](https://)`;
        const urlStart = from + sel.length + 3;
        return { insert, selectFrom: urlStart, selectTo: urlStart + 8 };
      }
      const insert = "[text](https://)";
      return { insert, selectFrom: from + 1, selectTo: from + 5 };
    }
  }
}

const DRAFT_PREFIX = "subetha.chat.draft:";
function loadDraft(key: string | undefined): string {
  if (!key) return "";
  try { return localStorage.getItem(DRAFT_PREFIX + key) ?? ""; } catch { return ""; }
}
function saveDraft(key: string | undefined, text: string): void {
  if (!key) return;
  try {
    if (text.trim()) localStorage.setItem(DRAFT_PREFIX + key, text);
    else localStorage.removeItem(DRAFT_PREFIX + key);
  } catch { /* private mode */ }
}

const FORMAT_BUTTONS: { kind: FormatKind; label: string; glyph: string; title: string }[] = [
  { kind: "bold", label: "Bold", glyph: "B", title: "Bold (Ctrl/Cmd+B)" },
  { kind: "italic", label: "Italic", glyph: "I", title: "Italic (Ctrl/Cmd+I)" },
  { kind: "strike", label: "Strikethrough", glyph: "S", title: "Strikethrough" },
  { kind: "code", label: "Inline code", glyph: "</>", title: "Inline code (Ctrl/Cmd+E)" },
  { kind: "codeblock", label: "Code block", glyph: "{ }", title: "Code block" },
  { kind: "quote", label: "Quote", glyph: "❝", title: "Blockquote" },
  { kind: "list", label: "Bulleted list", glyph: "•", title: "Bulleted list" },
  { kind: "link", label: "Link", glyph: "🔗", title: "Insert link" },
];

export function Composer(props: {
  data: ComposerData; placeholder: string; label: string;
  draftKey?: string;
  onDraftChange?: (key: string, hasDraft: boolean) => void;
  onSend: (text: string, attachments: PreparedAttachment[]) => Promise<boolean>;
  /** Uploads one file (omit to hide attaching). */
  onUpload?: (f: { name: string; bytes: Uint8Array; type?: string }) => Promise<UploadedFile>;
  onAddEmoji?: (name: string, bytes: Uint8Array, type: string) => Promise<boolean>;
  autoFocus?: boolean; extra?: ComponentChildren;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<Pending[]>([]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const [picker, setPicker] = useState(false);
  const [dragging, setDragging] = useState(false);

  const update = (key: number, patch: Partial<Pending>) => setFiles((fs) => fs.map((f) => (f.key === key ? { ...f, ...patch } : f)));
  const addFiles = (list: Iterable<File>) => {
    const up = latest.current.onUpload;
    if (!up) return;
    for (const file of list) {
      const key = ++pendingKey;
      const preview = kindOf(file.type) === "image" ? URL.createObjectURL(file) : undefined;
      setFiles((fs) => [...fs, { key, name: file.name || "file", size: file.size, type: file.type, status: "uploading", ...(preview ? { preview } : {}) }]);
      prepareAttachment(file, up).then(
        (attachment) => update(key, { status: "ready", attachment }),
        (e: unknown) => update(key, { status: "error", error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  const dropFile = (key: number) => setFiles((fs) => {
    const f = fs.find((x) => x.key === key);
    if (f?.preview) URL.revokeObjectURL(f.preview);
    return fs.filter((x) => x.key !== key);
  });
  useEffect(() => () => { for (const f of filesRef.current) if (f.preview) URL.revokeObjectURL(f.preview); }, []);

  const uploading = files.some((f) => f.status === "uploading");
  const submit = () => {
    const v = view.current;
    if (!v || busy) return true;
    const text = v.state.doc.toString();
    const pending = filesRef.current;
    if (pending.some((f) => f.status === "uploading")) return true;
    const ready = pending.filter((f) => f.status === "ready");
    const attachments = ready.map((f) => f.attachment!);
    if (!text.trim() && !attachments.length) return true;
    setBusy(true);
    void latest.current.onSend(text, attachments).then((ok) => {
      setBusy(false);
      if (ok) {
        // Clear only what was sent, in case the person kept typing or attaching.
        if (view.current?.state.doc.toString() === text) {
          view.current.dispatch({ changes: { from: 0, to: view.current.state.doc.length, insert: "" } });
          saveDraft(latest.current.draftKey, "");
          if (latest.current.draftKey) latest.current.onDraftChange?.(latest.current.draftKey, false);
        }
        const sent = new Set(ready.map((f) => f.key));
        for (const f of ready) if (f.preview) URL.revokeObjectURL(f.preview);
        setFiles((fs) => fs.filter((f) => !sent.has(f.key) && f.status !== "error"));
      }
      view.current?.focus();
    });
    return true;
  };
  const insert = (s: string) => {
    const v = view.current;
    if (!v) return;
    const { from } = v.state.selection.main;
    const before = from > 0 ? v.state.sliceDoc(from - 1, from) : "";
    v.dispatch(v.state.replaceSelection(`${before && !/\s/.test(before) ? " " : ""}${s} `));
    v.focus();
  };
  const format = (kind: FormatKind) => {
    const v = view.current;
    if (!v) return true;
    const { from, to } = v.state.selection.main;
    const res = applyFormat(v.state.doc.toString(), from, to, kind);
    v.dispatch({
      changes: { from, to, insert: res.insert },
      selection: { anchor: res.selectFrom, head: res.selectTo },
    });
    v.focus();
    return true;
  };
  const formatRef = useRef(format);
  formatRef.current = format;
  const submitRef = useRef(submit);
  submitRef.current = submit;

  useEffect(() => {
    const source = (ctx: CompletionContext): CompletionResult | null => {
      const r = completeReference(ctx.state.doc.toString(), latest.current.data, { offset: ctx.pos, explicit: ctx.explicit });
      if (!r) return null;
      return { from: r.from, ...(r.to !== undefined ? { to: r.to } : {}), options: r.options, ...(r.validFor ? { validFor: r.validFor } : {}) };
    };
    const initialDoc = loadDraft(props.draftKey);
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: initialDoc,
        extensions: [
          history(),
          EditorView.lineWrapping,
          placeholderExt(props.placeholder),
          EditorView.contentAttributes.of({ "aria-label": props.label, "aria-multiline": "true" }),
          // Enter picks the highlighted completion as soon as the list shows.
          autocompletion({ override: [source], icons: false, interactionDelay: 0 }),
          Prec.high(keymap.of([
            // While the completion list is open, Enter picks from it and never sends.
            { key: "Enter", run: (v) => (completionStatus(v.state) === "active" ? (acceptCompletion(v), true) : submitRef.current()) },
            { key: "Shift-Enter", run: insertNewline },
            { key: "Mod-b", run: () => formatRef.current("bold") },
            { key: "Mod-i", run: () => formatRef.current("italic") },
            { key: "Mod-e", run: () => formatRef.current("code") },
          ])),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          refs,
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            const key = latest.current.draftKey;
            if (!key) return;
            const doc = u.state.doc.toString();
            saveDraft(key, doc);
            latest.current.onDraftChange?.(key, !!doc.trim());
          }),
          EditorView.domEventHandlers({
            paste: (e, view) => {
              const pasted = [...(e.clipboardData?.files ?? [])];
              if (pasted.length && latest.current.onUpload) {
                e.preventDefault();
                addFilesRef.current(pasted);
                return true;
              }
              const ref = permalinkReference(plainLink(e.clipboardData?.getData("text/plain").trim() ?? ""), latest.current.data.ws, chatOrigins);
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

  const canAttach = !!props.onUpload;
  return (
    <div
      class={`composer${busy ? " busy" : ""}${dragging ? " dragging" : ""}`}
      onDragOver={(e) => { if (canAttach && e.dataTransfer?.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={(e) => { if (!canAttach || !e.dataTransfer?.files.length) return; e.preventDefault(); setDragging(false); addFiles([...e.dataTransfer.files]); }}
    >
      {files.length > 0 && (
        <ul class="pending-files" aria-label="Attachments">
          {files.map((f) => (
            <li key={f.key} class={`pending ${f.status}`} title={f.error ?? f.name}>
              {f.preview ? <img src={f.preview} alt="" /> : <span class="pending-icon" aria-hidden="true">{kindOf(f.type) === "video" ? "🎬" : kindOf(f.type) === "audio" ? "🎵" : "📄"}</span>}
              <span class="pending-name">{f.name}</span>
              <span class="muted small">{f.status === "uploading" ? "uploading…" : f.status === "error" ? f.error : formatSize(f.size)}</span>
              <button class="icon" aria-label={`Remove ${f.name}`} title="Remove" onClick={() => dropFile(f.key)}>✕</button>
            </li>
          ))}
        </ul>
      )}
      <div class="fmt-toolbar" role="toolbar" aria-label="Formatting">
        {FORMAT_BUTTONS.map((b) => (
          <button key={b.kind} type="button" class={`icon fmt-btn fmt-${b.kind}`} aria-label={b.label} title={b.title} onClick={() => format(b.kind)}>{b.glyph}</button>
        ))}
      </div>
      <div class="editor" ref={host} />
      <div class="composer-bar">
        {canAttach && (
          <>
            <button class="icon" aria-label="Attach files" title="Attach files" onClick={() => fileInput.current?.click()}>📎</button>
            <input ref={fileInput} type="file" multiple hidden aria-label="Files to attach" data-testid="composer-files"
              onChange={(e) => { addFiles([...(e.currentTarget.files ?? [])]); e.currentTarget.value = ""; }} />
          </>
        )}
        <span class="picker-anchor">
          <button class="icon" aria-label="Insert emoji" title="Insert emoji" aria-expanded={picker} onClick={() => setPicker(!picker)}>😀</button>
          {picker && <EmojiPicker custom={props.data.emoji} onPick={(c) => insert(`:${c.name}:`)} onClose={() => setPicker(false)} {...(props.onAddEmoji ? { onAdd: props.onAddEmoji } : {})} />}
        </span>
        {props.extra}
        <span class="hint muted">**bold** _italic_ `code` · @ # : to reference · Shift+Enter for a new line</span>
        <button class="send" onClick={() => submit()} disabled={busy || uploading} title={uploading ? "Waiting for uploads" : undefined}>Send</button>
      </div>
    </div>
  );
}
