// The emoji picker (CHAT_PLAN §3.5): search, the workspace's custom emoji, and the system set by
// group. Used for reactions and by the composer. Members can add a custom emoji from its footer.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CUSTOM_EMOJI_RE, EMOJI_GROUPS, isSystemShortcode, systemEmoji } from "@subetha/sdk/chat";
import {
  applySkinTone, emojiImageUrl, emojiStyle, searchEmoji, setEmojiStyle, setSkinTone, SKIN_TONE_LABELS, skinTone, withSkinTone,
  type CustomEmoji, type EmojiChoice, type SkinTone,
} from "./emoji.ts";
import { emojiImage } from "./media.ts";

const GROUP_ICONS: Record<string, string> = {
  "smileys-emotion": "😀", "people-body": "👋", "animals-nature": "🐻", "food-drink": "🍔", "travel-places": "✈️",
  activities: "⚽", objects: "💡", symbols: "❤️", flags: "🏁",
};
const GROUP_NAMES: Record<string, string> = {
  "smileys-emotion": "Smileys & emotion", "people-body": "People & body", "animals-nature": "Animals & nature", "food-drink": "Food & drink",
  "travel-places": "Travel & places", activities: "Activities", objects: "Objects", symbols: "Symbols", flags: "Flags",
};

export function EmojiPicker(props: {
  custom: CustomEmoji;
  onPick: (choice: EmojiChoice) => void;
  onClose: () => void;
  /** Lets the viewer add a custom emoji (members; not guests or bots). */
  onAdd?: (name: string, bytes: Uint8Array, type: string) => Promise<boolean>;
  label?: string;
}) {
  const [q, setQ] = useState("");
  const [group, setGroup] = useState<string>(props.custom.size ? "custom" : EMOJI_GROUPS[0]!);
  const [adding, setAdding] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    search.current?.focus();
    // Clicks inside the picker's anchor (which holds the button that toggles it) don't close it.
    const onDown = (e: MouseEvent) => { const scope = root.current?.parentElement ?? root.current; if (scope && !scope.contains(e.target as Node)) props.onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey, true); };
  }, []);

  const tone = skinTone.value;
  const style = emojiStyle.value;
  const shown: EmojiChoice[] = useMemo(() => {
    if (q.trim()) return searchEmoji(q, props.custom, 120, tone);
    if (group === "custom") return [...props.custom].sort(([a], [b]) => a.localeCompare(b)).map(([name, url]) => ({ name, url }));
    return systemEmoji().filter((e) => e.group === group).map((e) => withSkinTone({ name: e.name, emoji: e.emoji }, tone));
  }, [q, group, props.custom, tone]);

  const pick = (c: EmojiChoice) => { props.onPick(c); props.onClose(); };

  return (
    <div class="picker" ref={root} role="dialog" aria-label={props.label ?? "Emoji picker"}>
      {adding ? <AddEmoji onAdd={props.onAdd!} done={() => { setAdding(false); setGroup("custom"); }} /> : (
        <>
          <input ref={search} class="picker-search" type="search" placeholder="Search emoji" aria-label="Search emoji" value={q}
            onInput={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && shown[0]) { e.preventDefault(); pick(shown[0]); } }} />
          {!q.trim() && (
            <div class="picker-tabs" role="tablist">
              {props.custom.size > 0 && <button role="tab" aria-selected={group === "custom"} title="Custom" aria-label="Custom emoji" class={group === "custom" ? "on" : ""} onClick={() => setGroup("custom")}>⭐</button>}
              {EMOJI_GROUPS.map((g) => (
                <button key={g} role="tab" aria-selected={group === g} title={GROUP_NAMES[g] ?? g} aria-label={GROUP_NAMES[g] ?? g} class={group === g ? "on" : ""} onClick={() => setGroup(g)}>{GROUP_ICONS[g] ?? "•"}</button>
              ))}
            </div>
          )}
          <div class="picker-grid" role="listbox" aria-label={q.trim() ? "Matching emoji" : group === "custom" ? "Custom emoji" : (GROUP_NAMES[group] ?? group)}>
            {shown.map((c) => (
              <button key={c.name} role="option" aria-selected={false} class="picker-item" title={`:${c.name}:`} aria-label={`:${c.name}:`} onClick={() => pick(c)}>
                {c.url ? <img class="emoji custom" src={c.url} alt="" loading="lazy" /> : style === "twemoji" && c.emoji ? <img class="emoji img-emoji" src={emojiImageUrl(c.emoji)} alt={c.emoji} loading="lazy" /> : c.emoji}
              </button>
            ))}
            {!shown.length && <div class="muted small picker-empty">No emoji match “{q}”.</div>}
          </div>
          <div class="picker-foot picker-controls">
            <div class="skin-tones" role="radiogroup" aria-label="Skin tone">
              {([0, 1, 2, 3, 4, 5] as SkinTone[]).map((t) => (
                <button key={t} type="button" role="radio" aria-checked={tone === t} aria-label={SKIN_TONE_LABELS[t]} title={SKIN_TONE_LABELS[t]} class={`icon tone-btn${tone === t ? " on" : ""}`} onClick={() => setSkinTone(t)}>
                  {applySkinTone("✋", t)}
                </button>
              ))}
            </div>
            <button type="button" class="link small" id="emojiStyleToggle" title="Switch between system emoji and Twemoji SVG image set" onClick={() => setEmojiStyle(style === "twemoji" ? "native" : "twemoji")}>
              {style === "twemoji" ? "Set: Twemoji" : "Set: Native"}
            </button>
            {props.onAdd && <button type="button" class="link small" onClick={() => setAdding(true)}>Add custom…</button>}
          </div>
        </>
      )}
    </div>
  );
}

function AddEmoji({ onAdd, done }: { onAdd: (name: string, bytes: Uint8Array, type: string) => Promise<boolean>; done: () => void }) {
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clean = name.trim().replace(/^:|:$/g, "").toLowerCase();

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!CUSTOM_EMOJI_RE.test(clean)) return setError("Use 1–64 of a–z, 0–9, _ + - (not all digits).");
    if (isSystemShortcode(clean)) return setError(`:${clean}: is already a standard emoji.`);
    if (!file) return setError("Choose an image.");
    setBusy(true);
    try {
      const img = await emojiImage(file);
      if (await onAdd(clean, img.bytes, img.type)) done();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="add-emoji" onSubmit={submit}>
      <h3>Add a custom emoji</h3>
      <label for="emojiName">Name</label>
      <input id="emojiName" placeholder="partyparrot" value={name} onInput={(e) => { setName(e.currentTarget.value); setError(null); }} autocomplete="off" />
      <label for="emojiFile">Image (PNG, GIF or WebP; resized to 128×128)</label>
      <input id="emojiFile" type="file" accept="image/png,image/gif,image/webp,image/jpeg" onChange={(e) => { setFile(e.currentTarget.files?.[0] ?? null); setError(null); }} />
      {error && <div class="error small" role="alert">{error}</div>}
      <div class="row-actions">
        <button type="submit" class="small" disabled={busy}>{busy ? "Adding…" : `Add${clean ? ` :${clean}:` : ""}`}</button>
        <button type="button" class="secondary small" onClick={done}>Cancel</button>
      </div>
    </form>
  );
}
