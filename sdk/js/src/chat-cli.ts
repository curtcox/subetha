// `subetha chat …`: run a SubEtha Chat workspace from the terminal (CHAT_PLAN.md §8).
import { type SubEtha } from "./client.ts";
import { type Flags, type ChatIo, chatCli } from "./chat-cli-shared.ts";
import { workspaceCommands } from "./chat-cli-workspace.ts";
import { messageCommands } from "./chat-cli-messages.ts";
import { attentionCommands } from "./chat-cli-attention.ts";
import { slashCommands } from "./chat-cli-slash.ts";
import { adminCommands } from "./chat-cli-admin.ts";

const CHAT_HELP = `subetha chat — SubEtha Chat workspaces, channels and messages

  ROOM is WORKSPACE/CHANNEL (acme/general, @acme/#general) or WORKSPACE/dm:ID.

  subetha chat workspaces                         workspaces you belong to
  subetha chat create [WS] [--name N] [--description D]   create a workspace on a held handle (default: yours)
  subetha chat invite WS [--role member|guest|admin|bot] [--kind human|bot|agent] [--max-uses N]
                     [--expires 7d] [--credit USD]    prints the invite link to share; --credit gives
                                                  each joiner credit (up to $25, held from you now)
  subetha chat invites WS | invite revoke WS ID   open invites; revoking returns unclaimed credit
  subetha chat join LINK|WS CODE [--handle H] [--name N] [--agent A] [--accept MECH[,MECH…]]
                                                  with no token, LINK and --handle create an account
  subetha chat members WS
  subetha chat channels WS
  subetha chat channel create WS NAME [--private | --encrypted] [--description D] [--topic-line T]
  subetha chat channel join|leave ROOM [--accept MECH,…] | channel add ROOM HANDLE | channel archive ROOM
  subetha chat dm WS HANDLE[,HANDLE…] [MESSAGE] [--encrypted]   open (and post to) a DM
  subetha chat post ROOM [MESSAGE] [--thread ID] [--broadcast] [--plain] [--file PATH[,PATH…]]
  subetha chat reply ROOM ID [MESSAGE]
  subetha chat history ROOM [--limit N] [--before ID] [--after ID] [--json]
  subetha chat thread ROOM ID [--json]
  subetha chat edit ROOM ID MESSAGE | chat delete ROOM ID
  subetha chat react ROOM ID EMOJI [--remove] | chat pin ROOM ID [--remove]
  subetha chat tail ROOM                         follow a room live (its topic's stream)
  subetha chat upload WS FILE                     upload a file to attach to a later post
  subetha chat emoji WS | emoji add WS NAME FILE | emoji remove WS NAME   custom emoji

  End-to-end encrypted rooms (spec/chat.md §5): post, reply, edit, history and thread encrypt and
  decrypt with this machine's chat device key (made on first use, kept in the config).
  subetha chat keys ROOM                          get the room's key, and share it with members' devices
  subetha chat devices WS | device remove WS ID   devices registered for encrypted rooms
  subetha chat bridge …                           run an MCP bridge so a linked AI client (ChatGPT) can
                                                  read and post in encrypted rooms (subetha chat bridge help)

  Search and export (spec/chat.md §10):
  subetha chat search WS QUERY… [--relevant | --meaning] [--limit N] [--cursor C] [--json]
  subetha chat search --all QUERY…               every workspace you're in (same flags)
                      words, "phrases", -word, pre*, in:#c, in:@ws, from:@h|me, with:@h, mentions:@h|me,
                      to:me, on:|before:|after:|during:DATE, has:link|file|image|video|audio|pdf,
                      is:thread|root|system|dm|channel
  subetha chat export ROOM                        every message, oldest first, archive included (NDJSON)

  Attention (WHEN is 30s, 10m, 2h, 1d, an RFC 3339 time or Unix seconds):
  subetha chat unreads WS                         unread counts, mentions, levels, your inbox topic
  subetha chat read ROOM ID [--thread ID]         mark read up to ID (acknowledges notifications)
  subetha chat level ROOM follow|mute|ignore
  subetha chat follow ROOM ID [--remove]          follow (or stop following) a message's thread
  subetha chat remind WS WHEN [TEXT] [--room ROOM [--message ID]]
  subetha chat reminders WS [--all] | reminder snooze WS ID WHEN | reminder delete WS ID
  subetha chat post ROOM MESSAGE --at WHEN        schedule a post (text only)
  subetha chat scheduled WS [--all] | scheduled cancel WS ID

  Policies (TARGET is WS for the workspace, or a channel ROOM; spec/chat.md §6):
  subetha chat policy TARGET [--all]              mechanisms: state, who decided, whether they apply to you
  subetha chat policy set TARGET MECH=STATE …     forbid|deny|allow|inherit (admins; a channel's creator)
  subetha chat policy accept TARGET MECH[,MECH…] | policy withdraw TARGET MECH   your consent
  subetha chat policy audit WS [--channel C]      changes and consents (admins)
  subetha chat mechanisms                         the registry and the operator's states

  Slash commands (spec/chat.md §3.5):
  subetha chat run ROOM /COMMAND [TEXT…] [--thread ID]   run one, e.g. run acme/ops /deploy prod
  subetha chat commands WS [--channel C]          registered and built-in commands
  subetha chat command set WS NAME --description D [--webhook URL | --mcp URL --tool T [--token T]]
       [--args JSON] [--bot HANDLE] [--channel C] [--rotate-secret]   register (admins)
  subetha chat command delete WS NAME
  subetha chat respond WS NAME ID [MESSAGE] [--in-channel]   answer a command as its bot

  Feeds and webhooks (spec/chat.md §9):
  subetha chat feed ROOM [--thread ID] [--title T] | feed WS --inbox | feed WS --search QUERY
                                                  RSS, Atom and JSON Feed URLs
  subetha chat feeds WS [--all] | feed revoke WS ID
  subetha chat webhook add ROOM --incoming [--bot H] [--name N]        a URL taking Slack payloads
  subetha chat webhook add ROOM --url URL [--slack] [--trigger W,…] [--kinds post,reply] [--bot H]
  subetha chat webhooks WS [--channel C] | webhook delete|enable|disable|rotate WS ID
  subetha chat complete WS TEXT                   what @…, #…, :…: or /… completes to

  MESSAGE defaults to stdin (or is empty with --file); -e (--edit) writes it in $EDITOR.
  Messages are SubEtha Markdown unless --plain.`;

export async function chatCommand(client: SubEtha, pos: string[], flags: Flags, io: ChatIo, readStdin: () => Promise<string>): Promise<number> {
  const sub = pos.shift();
  const x = chatCli(client, pos, flags, io, readStdin);
  switch (sub) {
    case undefined: case "help":
      io.out(CHAT_HELP);
      return sub ? 0 : 1;
  }
  for (const group of [workspaceCommands, messageCommands, attentionCommands, slashCommands, adminCommands]) {
    const code = await group(sub, x);
    if (code !== undefined) return code;
  }
  throw new Error(`unknown chat command: ${sub}\n\n${CHAT_HELP}`);
}
