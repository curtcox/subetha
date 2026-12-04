// Feeds (spec/chat.md §9.1): a room, a thread or a member's notifications as RSS 2.0, Atom 1.0 or
// JSON Feed 1.1. Message text is SubEtha Markdown rendered to escaped HTML (@subetha/sdk/chat).

export const FEED_FORMATS = { rss: "application/rss+xml; charset=utf-8", atom: "application/atom+xml; charset=utf-8", json: "application/feed+json; charset=utf-8" } as const;
export type FeedFormat = keyof typeof FEED_FORMATS;
export const isFeedFormat = (v: string): v is FeedFormat => v in FEED_FORMATS;

export interface FeedItem {
  id: string;
  url: string;
  title: string;
  html: string;
  text: string;
  author?: string;
  published: number;
  updated?: number;
}

export interface FeedDoc {
  title: string;
  description: string;
  /** The page the feed is about (a channel, a thread, the app). */
  home: string;
  /** This feed's own URL. */
  self: string;
  items: FeedItem[];
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!)
  // Characters XML 1.0 doesn't allow.
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
const rfc822 = (t: number) => new Date(t * 1000).toUTCString().replace("GMT", "+0000");
const rfc3339 = (t: number) => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const latest = (d: FeedDoc) => d.items.reduce((m, i) => Math.max(m, i.updated ?? i.published), 0) || Math.floor(Date.now() / 1000);

/** A short title from a message's plain text: its first line, at most 80 characters. */
export function itemTitle(text: string, fallback: string): string {
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!line) return fallback;
  const chars = [...line];
  return chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : line;
}

export function renderFeed(format: FeedFormat, d: FeedDoc): string {
  if (format === "json") {
    return JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: d.title, home_page_url: d.home, feed_url: d.self, description: d.description,
      items: d.items.map((i) => ({
        id: i.id, url: i.url, title: i.title, content_html: i.html, content_text: i.text, date_published: rfc3339(i.published),
        ...(i.updated ? { date_modified: rfc3339(i.updated) } : {}), ...(i.author ? { authors: [{ name: i.author }] } : {}),
      })),
    }, null, 2);
  }
  if (format === "atom") {
    return [
      `<?xml version="1.0" encoding="utf-8"?>`,
      `<feed xmlns="http://www.w3.org/2005/Atom">`,
      `<id>${xml(d.self)}</id>`, `<title>${xml(d.title)}</title>`, `<subtitle>${xml(d.description)}</subtitle>`, `<updated>${rfc3339(latest(d))}</updated>`,
      `<link rel="self" type="application/atom+xml" href="${xml(d.self)}"/>`, `<link rel="alternate" type="text/html" href="${xml(d.home)}"/>`,
      `<author><name>SubEtha Chat</name></author>`, `<generator uri="https://subetha.us/">SubEtha</generator>`,
      ...d.items.map((i) => [
        `<entry>`, `<id>${xml(i.url)}</id>`, `<title>${xml(i.title)}</title>`, `<link rel="alternate" type="text/html" href="${xml(i.url)}"/>`,
        `<published>${rfc3339(i.published)}</published>`, `<updated>${rfc3339(i.updated ?? i.published)}</updated>`,
        ...(i.author ? [`<author><name>${xml(i.author)}</name></author>`] : []),
        `<content type="html">${xml(i.html)}</content>`, `</entry>`,
      ].join("\n")),
      `</feed>`, "",
    ].join("\n");
  }
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">`,
    `<channel>`, `<title>${xml(d.title)}</title>`, `<link>${xml(d.home)}</link>`, `<description>${xml(d.description)}</description>`,
    `<atom:link href="${xml(d.self)}" rel="self" type="application/rss+xml"/>`, `<lastBuildDate>${rfc822(latest(d))}</lastBuildDate>`, `<generator>SubEtha</generator>`, `<ttl>5</ttl>`,
    ...d.items.map((i) => [
      `<item>`, `<title>${xml(i.title)}</title>`, `<link>${xml(i.url)}</link>`, `<guid isPermaLink="true">${xml(i.url)}</guid>`, `<pubDate>${rfc822(i.published)}</pubDate>`,
      ...(i.author ? [`<dc:creator>${xml(i.author)}</dc:creator>`] : []), `<description>${xml(i.html)}</description>`, `</item>`,
    ].join("\n")),
    `</channel>`, `</rss>`, "",
  ].join("\n");
}
