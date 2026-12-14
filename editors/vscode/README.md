# SubEtha Chat for VS Code

Write [SubEtha Chat](https://subetha.us/docs/chat) messages in VS Code: SubEtha Markdown
highlighting, and the `subetha-chat-lsp` language server for

- completion of `@mentions`, `#channels`, `:emoji:`, `/commands` and `/command` arguments (from your workspace),
- signature help for `/commands` (parameters and descriptions),
- hover: a channel's description and member count, a member's name and role, an emoji, a `/command` and its arguments,
- links: `#channel` and message references open their permalinks,
- diagnostics: members, channels and emoji the workspace doesn't have, and `@channel`/`@here`.

Files named `*.subetha.md` or `*.subetha` use the language. `subetha chat post ROOM -e` opens one
in your `$EDITOR` (`export EDITOR="code --wait"`).

## Settings

- `subethaChat.workspace`: the workspace you write for, e.g. `acme`.
- `subethaChat.url`: the relay (default: the `subetha` CLI's login, else `https://subetha.us`).
- **SubEtha Chat: Set Token** stores a token in VS Code's secret storage. Without one, the server
  uses `SUBETHA_TOKEN` or the `subetha` CLI's saved login.

## Building

```bash
pnpm --filter subetha-chat build
cd editors/vscode && npx @vscode/vsce package --no-dependencies
```
