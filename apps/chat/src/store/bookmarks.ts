// Channel bookmarks.
import { openChannel } from "./policy.ts";
import { api, bookmarks, chat, fail, say, workspace } from "./state.ts";

export async function loadBookmarks(wsName = workspace.value?.ws, chName = openChannel()) {
  if (!wsName || !chName || !chat) { bookmarks.value = []; return; }
  try {
    const res = await chat.bookmarks(wsName, chName);
    if (workspace.value?.ws === wsName && openChannel() === chName) bookmarks.value = res.bookmarks;
  } catch { /* non-members or older relays */ }
}

export async function addBookmark(title: string, url: string): Promise<boolean> {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return false;
  try {
    await api().addBookmark(w.ws, ch, { title, url });
    await loadBookmarks(w.ws, ch);
    say("Bookmark added");
    return true;
  } catch (e) { fail(e); return false; }
}

export async function deleteBookmark(id: string) {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return;
  try {
    await api().deleteBookmark(w.ws, ch, id);
    await loadBookmarks(w.ws, ch);
    say("Bookmark removed");
  } catch (e) { fail(e); }
}
