// SubEtha Chat entry point: renders the app and routes clicks on /chat/ links in place.
import { render } from "preact";
import { App } from "./app.tsx";
import { internalRoute } from "./route.ts";
import { navigate, start } from "./store.ts";
import "./styles.css";

document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.("a");
  if (!a || a.target || a.hasAttribute("download")) return;
  const r = internalRoute(a.getAttribute("href") ?? "", location.origin);
  if (!r) return;
  e.preventDefault();
  navigate(r);
});

// An invite link's page carries its instructions as plain HTML for clients without JavaScript
// (workers/api/src/chat/invite-link.ts); the app shows its own join page instead.
document.getElementById("invite-static")?.remove();
render(<App />, document.getElementById("root")!);
void start();
