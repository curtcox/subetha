// SubEtha Chat entry point: renders the app and routes clicks on /chat/ links in place.
import { render } from "preact";
import { plainLink } from "./address.ts";
import { App } from "./app.tsx";
import { chatOrigins } from "./relay.ts";
import { startReports } from "./report.tsx";
import { internalRoute } from "./route.ts";
import { me, navigate, panel, route, start } from "./store.ts";
import "./styles.css";

startReports(() => (route.value.view !== "join" && !me.value ? "signin" : panel.value ?? route.value.view));

document.addEventListener("click", (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.("a");
  if (!a || a.target || a.hasAttribute("download")) return;
  const r = internalRoute(plainLink(a.getAttribute("href") ?? ""), chatOrigins);
  if (!r) return;
  e.preventDefault();
  navigate(r);
});

// An invite link's page carries its instructions as plain HTML for clients without JavaScript
// (workers/api/src/chat/invite-link.ts); the app shows its own join page instead.
document.getElementById("invite-static")?.remove();
render(<App />, document.getElementById("root")!);
void start();
