// Topics as MCP resources (MCP_PLAN.md phase 3): subetha-topic://alice/news is @alice/news and
// subetha-topic://t_… an unlisted topic (or subetha-topic://doorbell a global name). Reading one polls its cached messages (as the poll tool
// does) and renders them as Markdown. The list is the caller's own topics, which needs SubEtha's
// `topics` scope: a connector token without it lists none and can still read by URI.
import { isTopic } from "@subetha/sdk/protocol";

type Call = (path: string, init?: RequestInit) => Promise<Response>;
export const TOPIC_SCHEME = "subetha-topic://";
const AUDIENCE = { audience: ["user", "assistant"] };

/** @alice/news → subetha-topic://alice/news; t_… → subetha-topic://t_… */
export const topicUri = (topic: string) => `${TOPIC_SCHEME}${topic.replace(/^@/, "")}`;

/** The topic a subetha-topic:// URI names, or null. */
export function topicOfUri(uri: string): string | null {
  if (!uri.startsWith(TOPIC_SCHEME)) return null;
  const rest = uri.slice(TOPIC_SCHEME.length);
  const topic = rest.includes("/") ? `@${rest}` : rest;
  return isTopic(topic) && !topic.includes(",") ? topic : null;
}

export const TOPIC_RESOURCE_TEMPLATES = [
  { uriTemplate: `${TOPIC_SCHEME}{handle}/{name}`, name: "A topic", title: "A SubEtha topic", description: "A topic's cached messages (@handle/name), oldest first, as Markdown", mimeType: "text/markdown", annotations: AUDIENCE },
];

export async function listTopicResources(call: Call): Promise<Record<string, unknown>[]> {
  const r = await call("/v1/topics").catch(() => null);
  if (!r?.ok) return [];
  const { topics } = (await r.json()) as { topics?: { name: string; created_at?: number }[] };
  return (topics ?? []).map((t) => ({
    uri: topicUri(t.name), name: t.name, title: `Topic ${t.name}`, description: `The cached messages on ${t.name}`, mimeType: "text/markdown",
    annotations: { ...AUDIENCE, priority: 0.5 },
  }));
}

type Stored = { id: string; time: number; message?: string; title?: string; priority?: number; tags?: string[] };

export async function readTopicResource(call: Call, uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
  const topic = topicOfUri(uri);
  if (!topic) throw new Error("unknown resource");
  const path = topic.split("/").map(encodeURIComponent).join("/");
  const r = await call(`/${path}/json?poll=1&since=all`);
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  const messages = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Stored).slice(-50);
  const lines = messages.map((m) => {
    const head = [m.title ? `**${m.title}**` : null, new Date(m.time * 1000).toISOString().replace(".000Z", "Z"), `\`${m.id}\``, m.priority && m.priority !== 3 ? `priority ${m.priority}` : null, m.tags?.length ? m.tags.join(", ") : null];
    return `${head.filter(Boolean).join(" · ")}\n${m.message ?? ""}`;
  });
  return { uri, mimeType: "text/markdown", text: [`# ${topic}`, "", ...(lines.length ? lines : ["_(no cached messages)_"])].join("\n\n") };
}
