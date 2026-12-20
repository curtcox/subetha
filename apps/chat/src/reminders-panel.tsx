// The "Later" and reminders panels.
import * as S from "./store.ts";

export const when = (t: number) => new Date(t * 1000).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function LaterPanel() {
  const list = S.laterItems.value;
  const open = list.filter((x) => x.status === "open");
  const done = list.filter((x) => x.status === "done");
  const row = (item: (typeof list)[number]) => {
    const link = S.reminderLink(item);
    return (
      <li key={item.id} class="reminder">
        <div>
          {link ? <a href={link}>{item.text || `Message in ${item.room.startsWith("c_") ? `#${item.room.slice(2)}` : "DM"}`}</a> : <span>{item.text || item.message_id}</span>}
          <div class="muted small">Saved {when(item.created_at)}</div>
        </div>
        <div class="row-actions">
          <button class="secondary small" onClick={() => void S.setLaterStatus(item.id, item.status === "open" ? "done" : "open")}>
            {item.status === "open" ? "Mark done" : "Reopen"}
          </button>
          <button class="secondary small" aria-label={`Remove saved item: ${item.text || item.message_id}`} onClick={() => void S.deleteLaterItem(item.id)}>Remove</button>
        </div>
      </li>
    );
  };
  return (
    <div class="panel" role="region" aria-label="Saved for later">
      <header class="room-head"><h2>Later</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
        <p class="muted small">Use 🔖 on any message to save it here across devices.</p>
        <h3>In progress</h3>
        {open.length ? <ul class="reminders" id="laterOpen">{open.map(row)}</ul> : <p class="muted">Nothing saved.</p>}
        {done.length > 0 && (<><h3>Completed</h3><ul class="reminders" id="laterDone">{done.map(row)}</ul></>)}
      </div>
    </div>
  );
}

export function RemindersPanel() {
  const list = S.reminders.value;
  const pending = list.filter((r) => r.state === "pending");
  const fired = list.filter((r) => r.state === "fired").reverse();
  const cal = S.calendarUrl();
  const row = (r: (typeof list)[number]) => {
    const link = S.reminderLink(r);
    return (
      <li key={r.id} class="reminder">
        <div>
          {link ? <a href={link}>{r.text}</a> : <span>{r.text}</span>}
          <div class="muted small">{r.state === "fired" ? `Reminded ${when(r.fired_at ?? r.at)}` : when(r.at)}</div>
        </div>
        <div class="row-actions">
          <button class="secondary small" onClick={() => void S.snoozeReminder(r.id, 3600)}>{r.state === "fired" ? "Again in 1 h" : "+1 h"}</button>
          <button class="secondary small" aria-label={`Delete reminder: ${r.text}`} onClick={() => void S.deleteReminder(r.id)}>Delete</button>
        </div>
      </li>
    );
  };
  return (
    <div class="panel" role="region" aria-label="Reminders">
      <header class="room-head"><h2>Reminders</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
        <p class="muted small">Use ⏰ on a message to be reminded about it. Reminders arrive in your notifications (and wherever you route them).</p>
        <h3>Upcoming</h3>
        {pending.length ? <ul class="reminders" id="pendingReminders">{pending.map(row)}</ul> : <p class="muted">Nothing scheduled.</p>}
        {fired.length > 0 && (<><h3>Done</h3><ul class="reminders">{fired.map(row)}</ul></>)}
        {cal && (
          <details class="small">
            <summary>Add to a calendar app</summary>
            <p class="muted">Subscribe to this feed. It contains your sign-in token: don't share it.</p>
            <code class="wrap">{cal}</code>
          </details>
        )}
      </div>
    </div>
  );
}
