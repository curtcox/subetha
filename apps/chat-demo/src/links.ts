// The chat app links to its relay: to rooms, files, documents and the console. Here those links
// stay in the demo, show files from memory, or open the real site in another tab.
import { options, type VNode } from "preact";
import { shownUrl } from "./relay/files.ts";
import type { DemoRelay } from "./relay/relay.ts";
import { RELAY } from "./relay/state.ts";

type Props = Record<string, unknown>;

/** `/chat/…` and `/join/…`, on this page or the relay, as an address in this page. */
const inPage = (href: string) => /^(?:https:\/\/subetha\.us)?(\/(?:chat|join)\/.*)$/.exec(href)?.[1];

export function adaptLinks(relay: DemoRelay, replaced: Map<unknown, () => void>) {
  const before = options.vnode;
  options.vnode = (v: VNode) => {
    if (typeof v.type === "string") adapt(v.type, v.props as Props);
    before?.(v);
  };
  const adapt = (type: string, props: Props) => {
    const instead = replaced.get(props.onClick);
    if (instead) props.onClick = instead;
    for (const k of ["src", "poster"]) if (typeof props[k] === "string") props[k] = shownUrl(relay.state, props[k]);
    if (type !== "a" || typeof props.href !== "string") return;
    const path = inPage(props.href);
    if (path) { props.href = `#${path}`; delete props.target; }
    else if (props.href.startsWith(`${RELAY}/file/`)) props.href = shownUrl(relay.state, props.href);
    else if (props.href.startsWith(RELAY)) { props.target = "_blank"; props.rel = "noopener noreferrer"; }
  };
}
