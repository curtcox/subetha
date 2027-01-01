// Where the relay is. The app may be served by the relay itself, or from an origin of its own
// (CHAT_ORIGIN_PLAN.md): then VITE_RELAY_URL, read when the app is built, names the relay.
// What is the app's own (its routes, its storage) stays with `location`; the rest comes from here.
const here = typeof location === "undefined" ? "" : location.origin;

/** The relay's origin. */
export const relayOrigin: string = import.meta.env.VITE_RELAY_URL || here;
/** Whether the relay serves this page, so that both share storage and the console's sign-in. */
export const onRelay = relayOrigin === here;
/** A page or file of the relay's, as a whole URL. */
export const relayUrl = (path: string): string => relayOrigin + path;
/** Origins whose /chat/ and /join/ links open in this app: its own, and the relay's. */
export const chatOrigins: readonly string[] = onRelay ? [here] : [here, relayOrigin];
