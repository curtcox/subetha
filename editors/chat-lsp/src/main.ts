// The stdio entry point: `subetha-chat-lsp` (or `node dist/server.cjs --stdio`). Settings come
// from the client's initializationOptions or `subethaChat` configuration, else SUBETHA_URL,
// SUBETHA_TOKEN and SUBETHA_WORKSPACE, else the `subetha` CLI's saved login.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createConnection, ProposedFeatures } from "vscode-languageserver/node";
import { startServer } from "./server.ts";

function savedLogin(): { baseUrl?: string; token?: string } {
  try {
    const dir = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    return JSON.parse(readFileSync(join(dir, "subetha", "config.json"), "utf8")) as { baseUrl?: string; token?: string };
  } catch {
    return {};
  }
}

const saved = savedLogin();
const url = process.env.SUBETHA_URL ?? saved.baseUrl;
const token = process.env.SUBETHA_TOKEN ?? saved.token;
const workspace = process.env.SUBETHA_WORKSPACE;
startServer(createConnection(ProposedFeatures.all), { defaults: { ...(url ? { url } : {}), ...(token ? { token } : {}), ...(workspace ? { workspace } : {}) } });
