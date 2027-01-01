// The chat demo's entry point: SubEtha Chat as it is, talking to a relay inside this page
// (relay/), in a workspace of sample people and scripted agents (story/, agents/).
import { render } from "preact";
import { bringToLife } from "./agents/agents.ts";
import { shareKeys } from "./agents/keyholders.ts";
import { inOneTab, openDemo } from "./keep.ts";
import { adaptLinks } from "./links.ts";
import { tick } from "./relay/attention.ts";
import { DEMO_TOKEN, demoFetch, demoWebSocket } from "./relay/network.ts";
import { withPreviews } from "./story/seed.ts";
import "./styles.css";

let sync = () => {};
const { relay, isNew, restart } = await openDemo(() => sync());
withPreviews(relay);
globalThis.fetch = demoFetch(relay);
globalThis.WebSocket = demoWebSocket(relay);

// The app reads these as it loads, so it is imported only now.
localStorage.setItem("subetha.chat.session", DEMO_TOKEN);
if (!/^#\/(chat|join)\//.test(location.hash)) history.replaceState(null, "", "#/chat/@tidepool/general");
const [S, { Bar, Tour, startTour, watchTour }] = await Promise.all([import("@subetha/chat/src/store.ts"), import("./tour.tsx")]);

const stayIn = () => S.say("The demo has one account, and you're it. On subetha.us this is where you'd sign in or out.");
adaptLinks(relay, new Map<unknown, () => void>([[S.signOut, stayIn], [S.signInWithConsole, stayIn]]));
window.open = (url) => { S.say(`The demo stops here. On a real relay this opens ${new URL(String(url), location.href).hostname}.`); return null; };

const { cast, director } = bringToLife(relay);
shareKeys(relay, cast);
sync = watchTour(relay);
inOneTab(() => {
  director.resume();
  director.start("hello");
  setInterval(() => tick(relay), 3000);
});

startTour(isNew);
render(<Bar restart={restart} />, document.getElementById("bar")!);
render(<Tour relay={relay} />, document.getElementById("side")!);
await import("@subetha/chat/src/main.tsx");
