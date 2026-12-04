// SubEtha Chat for VS Code: the SubEtha Markdown grammar (syntaxes/), and subetha-chat-lsp for
// completion, hover, permalinks and diagnostics. The token is kept in VS Code's secret storage
// (SubEtha Chat: Set Token); without one the server uses the `subetha` CLI's login.
import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageClient, TransportKind, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";

const SECRET = "subethaChat.token";
let client: LanguageClient | undefined;

async function settings(context: vscode.ExtensionContext) {
  const cfg = vscode.workspace.getConfiguration("subethaChat");
  const token = await context.secrets.get(SECRET);
  return {
    ...(cfg.get<string>("url") ? { url: cfg.get<string>("url") } : {}),
    ...(cfg.get<string>("workspace") ? { workspace: cfg.get<string>("workspace") } : {}),
    ...(token ? { token } : {}),
  };
}

async function start(context: vscode.ExtensionContext) {
  const module = context.asAbsolutePath(path.join("dist", "server.cjs"));
  const server: ServerOptions = { run: { module, transport: TransportKind.ipc }, debug: { module, transport: TransportKind.ipc } };
  const options: LanguageClientOptions = {
    documentSelector: [{ language: "subetha-markdown" }],
    initializationOptions: await settings(context),
  };
  client = new LanguageClient("subethaChat", "SubEtha Chat", server, options);
  await client.start();
}

async function restart(context: vscode.ExtensionContext) {
  await client?.stop();
  await start(context);
}

export async function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand("subethaChat.setToken", async () => {
      const token = await vscode.window.showInputBox({ prompt: "A SubEtha token that can read your workspace (subetha token create)", password: true, ignoreFocusOut: true });
      if (!token) return;
      await context.secrets.store(SECRET, token.trim());
      await restart(context);
    }),
    vscode.commands.registerCommand("subethaChat.clearToken", async () => {
      await context.secrets.delete(SECRET);
      await restart(context);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("subethaChat")) void restart(context); }),
  );
  await start(context);
}

export async function deactivate() {
  await client?.stop();
}
