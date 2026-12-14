# subetha-chat-lsp

A language server (LSP 3.17, stdio or Node IPC) for SubEtha Chat messages: completion of
`@mentions`, `#channels`, `:emoji:`, `/commands` and `/command` arguments through the relay's lookup
API (`GET /v1/chat/{ws}/complete`), signature help for `/commands`, hover, document links to
permalinks, and diagnostics.

Settings, first found wins: the client's `initializationOptions` or `subethaChat` configuration
(`url`, `token`, `workspace`); `SUBETHA_URL`, `SUBETHA_TOKEN`, `SUBETHA_WORKSPACE`; the `subetha`
CLI's saved login (`~/.config/subetha/config.json`).

```bash
pnpm --filter @subetha/chat-lsp build
SUBETHA_WORKSPACE=acme node editors/chat-lsp/bin/subetha-chat-lsp.js --stdio
```

Neovim (0.10+), for `*.subetha.md` files:

```lua
vim.filetype.add({ pattern = { [".*%.subetha%.md"] = "subetha" } })
vim.api.nvim_create_autocmd("FileType", { pattern = "subetha", callback = function()
  vim.lsp.start({ name = "subetha-chat", cmd = { "subetha-chat-lsp", "--stdio" },
    init_options = { workspace = "acme" } })
end })
```
