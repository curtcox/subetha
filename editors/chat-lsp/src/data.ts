// What the language server knows about a workspace: its channels, members and custom emoji, as
// the configured account sees them. Fetched from the relay and kept for a minute.
import { SubEtha } from "@subetha/sdk";
import { ChatClient, type ChatChannel, type ChatEmoji, type ChatMember, type ChatCompletions } from "@subetha/sdk/chat";

export interface Settings {
  /** Relay URL (default https://subetha.us). */
  url?: string;
  /** A token that can read the workspace. */
  token?: string;
  /** The workspace messages are written for (its handle). */
  workspace?: string;
}

export interface Snapshot {
  channels: Map<string, ChatChannel>;
  members: Map<string, ChatMember>;
  emoji: Map<string, ChatEmoji>;
}

const TTL_MS = 60_000;

export class WorkspaceData {
  private chat: ChatClient | null = null;
  private cache: { at: number; snap: Promise<Snapshot | null> } | null = null;
  readonly base: string;
  readonly workspace: string | null;
  readonly settings: Settings;
  private readonly log: (s: string) => void;

  constructor(settings: Settings, log: (s: string) => void = () => {}, fetchImpl?: typeof fetch) {
    this.settings = settings;
    this.log = log;
    this.base = (settings.url ?? "https://subetha.us").replace(/\/+$/, "");
    this.workspace = settings.workspace?.replace(/^@/, "") || null;
    if (settings.token && this.workspace) this.chat = new ChatClient(new SubEtha({ baseUrl: this.base, token: settings.token, ...(fetchImpl ? { fetch: fetchImpl } : {}) }));
  }

  get configured(): boolean {
    return !!this.chat;
  }

  /** The workspace as last fetched (refetched after a minute); null without settings or on error. */
  snapshot(): Promise<Snapshot | null> {
    if (!this.chat || !this.workspace) return Promise.resolve(null);
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.snap;
    const ws = this.workspace, chat = this.chat;
    const snap = (async () => {
      try {
        const [c, m, e] = await Promise.all([chat.channels(ws), chat.members(ws), chat.emoji(ws)]);
        return {
          channels: new Map(c.channels.map((x) => [x.name, x])),
          members: new Map(m.members.map((x) => [x.handle, x])),
          emoji: new Map(e.emoji.map((x) => [x.name, x])),
        };
      } catch (err) {
        this.log(`subetha-chat-lsp: couldn't read @${ws}: ${(err as Error).message}`);
        this.cache = null;
        return null;
      }
    })();
    this.cache = { at: Date.now(), snap };
    return snap;
  }

  /** The relay's completions for the token being typed (`#gen`, `@al`, `:tad`, `/dep`). */
  async complete(q: string): Promise<ChatCompletions | null> {
    if (!this.chat || !this.workspace) return null;
    try {
      return await this.chat.complete(this.workspace, q, { limit: 50 });
    } catch (err) {
      this.log(`subetha-chat-lsp: completion failed: ${(err as Error).message}`);
      return null;
    }
  }
}
